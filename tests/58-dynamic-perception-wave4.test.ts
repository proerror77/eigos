import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentCard } from '@a2a-js/sdk';
import { createApp } from '../apps/gateway/app.js';
import { configSchema } from '../packages/core/config.js';
import { diningReservationData } from '../packages/ontology/dining-reservations.js';
import { merchantAgentBookingData, merchantAgentData } from '../packages/ontology/merchant-agents.js';
import { Ontology } from '../packages/ontology/model.js';
import { networkContract } from '../packages/ontology/network-contract.js';
import { businessGrants, setGrants } from '../packages/runtime/access.js';
import { ExecutionTrace } from '../packages/runtime/execution-trace.js';
import {
  buildMerchantAgentCard,
  canonicalTermsDigest,
  generateMerchantKeyPair,
  readAgentCardContracts,
  signCommitmentReceipt,
  type SignedCommitmentReceipt,
} from '../packages/runtime/network-federation.js';
import { Objects } from '../packages/runtime/objects.js';
import { fixture, principal } from './fixture.js';
import { startDiningTestMerchant } from './dining-web-fixture.js';

const pinnedContractDigest = new Ontology(networkContract).digest;

async function startSyntheticMerchantAgent(options: {
  name: string;
  tamperSignature?: boolean;
  wrongContractDigest?: boolean;
}) {
  const keys = await generateMerchantKeyPair(`key-${options.name}`, 'EdDSA');
  const rogueKeys = await generateMerchantKeyPair(`rogue-${options.name}`, 'EdDSA');
  const bookings = new Map<string, { state: string; receipts: SignedCommitmentReceipt[] }>();
  const calls: string[] = [];

  const server = http.createServer(async (req, res) => {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    if (req.method === 'GET' && req.url === '/.well-known/jwks.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(keys.jwks));
      return;
    }
    if (req.method === 'GET' && req.url === '/.well-known/agent-card.json') {
      const card = buildMerchantAgentCard({
        name: options.name,
        description: `Synthetic merchant agent ${options.name}`,
        url: `${baseUrl}/a2a`,
        contracts: [{
          id: networkContract.id,
          version: networkContract.version,
          digest: options.wrongContractDigest ? '0'.repeat(64) : pinnedContractDigest,
          interfaces: ['Commitment', 'TableReservation'],
          jwksUri: `${baseUrl}/.well-known/jwks.json`,
        }],
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(AgentCard.toJSON(card)));
      return;
    }
    if (req.method === 'POST' && req.url === '/a2a') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id: string;
        params?: { message?: { parts?: { data?: Record<string, unknown> }[] } };
      };
      const data = rpc.params?.message?.parts?.[0]?.data ?? {};
      const action = String(data.action ?? '');
      const ref = data.object as { id?: string } | undefined;
      const bookingId = ref?.id ?? 'unknown';
      const termsDigest = String(data.termsDigest ?? '');
      calls.push(`${action}:${bookingId}`);

      const record = bookings.get(bookingId) ?? { state: 'offered', receipts: [] };
      const signingKey = options.tamperSignature ? rogueKeys : keys;
      const nowIso = new Date().toISOString();

      let artifactData: Record<string, unknown>;
      if (action === 'reconcile') {
        artifactData = { state: record.state, receipts: record.receipts };
      } else {
        const nextState = action === 'hold' ? 'held' : action === 'confirm' ? 'confirmed' : 'canceled';
        const step = action as 'hold' | 'confirm' | 'cancel';
        const receipt = await signCommitmentReceipt(
          {
            step,
            merchantRef: `M-${bookingId.slice(0, 12)}-${step}`,
            termsDigest,
            observedAt: nowIso,
            contractDigest: pinnedContractDigest,
          },
          signingKey.privateJwk,
          { kid: signingKey.kid, alg: 'EdDSA', issuer: baseUrl },
        );
        record.state = nextState;
        record.receipts = [...record.receipts, receipt];
        bookings.set(bookingId, record);
        artifactData = { state: nextState, receipt };
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          task: {
            id: randomUUID(),
            artifacts: [{ artifactId: randomUUID(), parts: [{ data: artifactData }] }],
          },
        },
      }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    baseUrl,
    agentCardUrl: `${baseUrl}/.well-known/agent-card.json`,
    a2aEndpoint: `${baseUrl}/a2a`,
    jwksUri: `${baseUrl}/.well-known/jwks.json`,
    calls,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

test('EIGOS v54 Wave 4 P5B: Gateway Agent Card advertises EigosNetwork v2 and DiningReservation executes NetTableReservation confirm+cancel', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eigos-wave4-dining-'));
  const merchant = await startDiningTestMerchant();
  const diningWeb = join(directory, 'connection.json');
  const timeZone = 'Asia/Singapore';
  const terms = {
    restaurant: 'Wave4 Dining Bar',
    city: 'Singapore',
    time: '19:30',
    partySize: 2,
    date: new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeZone }).format(new Date(Date.now() + 86400000)),
  };
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  let gateway: http.Server | undefined;
  try {
    await writeFile(diningWeb, JSON.stringify({
      owner: principal.owner, restaurant: terms.restaurant, city: terms.city, timeZone, sandboxOrigin: merchant.origin,
    }), { mode: 0o600 });
    f = await fixture(undefined, undefined, undefined, undefined, { diningWeb }, {}, { sandbox: true });
    assert(Number(f.model.document.version) >= 54);

    // 1. Live Gateway /.well-known/agent-card.json advertises EigosNetwork v2 (all 4 interfaces) with exact digest.
    const token = randomUUID() + randomUUID();
    const { app } = createApp(configSchema.parse({
      DATABASE_URL: process.env.EIGOS_TEST_DATABASE_URL,
      EIGOS_AUTH_MODE: 'development',
      EIGOS_DEV_TOKEN: token,
      EIGOS_AGENT_SANDBOX_ENABLED: 'true',
      PUBLIC_URL: 'http://127.0.0.1',
      EIGOS_DINING_WEB_CONNECTION_FILE: diningWeb,
    }), f.db, f.source);
    gateway = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => gateway!.once('listening', resolve).once('error', reject));
    const gwUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;

    const cardRes = await fetch(`${gwUrl}/.well-known/agent-card.json`);
    assert.equal(cardRes.status, 200);
    const contracts = readAgentCardContracts(await cardRes.json());
    const netContract = contracts.find(c => c.id === 'EigosNetwork');
    assert.ok(netContract, 'Gateway Agent Card advertises EigosNetwork');
    assert.equal(netContract.version, '2');
    assert.equal(netContract.digest, pinnedContractDigest);
    assert.deepEqual(netContract.interfaces, ['Commitment', 'TableReservation', 'HotelStay', 'RideCommitment']);

    // 2. DiningReservation resolves NetTableReservation.confirm and NetTableReservation.cancel end-to-end!
    merchant.flags.loseReply = false;
    const objects = new Objects(f.db, f.model, f.access);
    const reservation = await f.capabilities.actions.apply(f.access, f.model, 'PrepareDiningTestReservation', terms, 'w4-prep');
    const offered = diningReservationData.parse((await objects.read(reservation)).properties);
    assert.equal(offered.state, 'offered');
    assert.equal(offered.termsDigest, canonicalTermsDigest(terms));

    const confirmCall = f.model.resolveAction(reservation, 'NetTableReservation', 'confirm', {
      commitment: reservation,
      approval: { termsDigest: offered.termsDigest, approvedAt: new Date().toISOString() },
      contact: { name: 'Guest', phone: 'relay-9001' },
    });
    await f.capabilities.actions.apply(f.access, f.model, confirmCall.action, confirmCall.input, 'w4-confirm');
    const confirmed = diningReservationData.parse((await objects.read(reservation)).properties);
    assert.equal(confirmed.state, 'confirmed');
    assert.equal(confirmed.receipts.length, 1);
    assert.equal(confirmed.receipts[0]!.step, 'confirm');

    const cancelCall = f.model.resolveAction(reservation, 'NetTableReservation', 'cancel', {
      commitment: reservation,
      reason: 'Schedule shifted',
    });
    await f.capabilities.actions.apply(f.access, f.model, cancelCall.action, cancelCall.input, 'w4-cancel');
    const canceled = diningReservationData.parse((await objects.read(reservation)).properties);
    assert.equal(canceled.state, 'canceled');
    assert.equal(canceled.receipts.length, 2);
    assert.equal(canceled.receipts[1]!.step, 'cancel');

    // Re-submitting or refreshing a canceled dining reservation must be rejected!
    await assert.rejects(
      f.capabilities.actions.apply(f.access, f.model, confirmCall.action, confirmCall.input, 'w4-resubmit-after-cancel'),
      /Canceled dining reservations/i,
    );
  } finally {
    if (gateway) await new Promise<void>(resolve => gateway!.close(() => resolve()));
    await f?.close();
    await merchant.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('EIGOS v54 Wave 4 P5B: MerchantAgent synthetic admission gate rejects rogue merchants and verifies Ed25519-signed MerchantAgentBooking lifecycle', async () => {
  const goodMerchant = await startSyntheticMerchantAgent({ name: 'NanxiangBistro' });
  const rogueMerchant = await startSyntheticMerchantAgent({ name: 'RogueBistro', tamperSignature: true });
  const staleMerchant = await startSyntheticMerchantAgent({ name: 'StaleContractBistro', wrongContractDigest: true });
  const f = await fixture(undefined, undefined, undefined, undefined, {}, {}, { sandbox: true });

  try {
    const objects = new Objects(f.db, f.model, f.access);
    const apply = (action: string, input: Record<string, unknown>, requestId: string) =>
      f.capabilities.actions.apply(f.access, f.model, action, input, requestId);

    // 0. Non-admin without manage_definition is denied RegisterMerchantAgent!
    await assert.rejects(
      apply('RegisterMerchantAgent', {
        id: 'merchant-denied',
        name: 'Denied Bistro',
        agentCardUrl: goodMerchant.agentCardUrl,
        a2aEndpoint: goodMerchant.a2aEndpoint,
        jwksUri: goodMerchant.jwksUri,
      }, 'reg-denied'),
      /Permission required: manage_definition/i,
    );
    await setGrants(f.db, principal.owner, [
      ...businessGrants(f.model, true),
      { resource: f.model.document.id, permission: 'manage_definition' },
    ]);
    await f.access.refresh();

    // 1. Register compliant merchant -> initially pending_verification & routable=false!
    const goodRef = await apply('RegisterMerchantAgent', {
      id: 'merchant-nanxiang',
      name: 'Nanxiang Bistro',
      agentCardUrl: goodMerchant.agentCardUrl,
      a2aEndpoint: goodMerchant.a2aEndpoint,
      jwksUri: goodMerchant.jwksUri,
    }, 'reg-good');
    const pending = merchantAgentData.parse((await objects.read(goodRef)).properties);
    assert.equal(pending.status, 'pending_verification');
    assert.equal(pending.routable, false);

    // Unverified merchant MUST be refused for booking preparation!
    const bookingTerms = {
      restaurant: 'Nanxiang Bistro',
      city: 'Shanghai',
      branch: 'JingAn',
      date: '2026-12-22',
      time: '19:00',
      partySize: 4,
      seating: 'private_room' as const,
    };
    await assert.rejects(
      apply('PrepareMerchantAgentBooking', { agent: goodRef, terms: bookingTerms }, 'prep-before-verify'),
      /synthetic admission verification/i,
    );

    // 2. Rogue merchant (wrong signing key) fails admission -> rejected & routable=false!
    const rogueRef = await apply('RegisterMerchantAgent', {
      id: 'merchant-rogue',
      name: 'Rogue Bistro',
      agentCardUrl: rogueMerchant.agentCardUrl,
      a2aEndpoint: rogueMerchant.a2aEndpoint,
      jwksUri: rogueMerchant.jwksUri,
    }, 'reg-rogue');
    await apply('VerifyMerchantAgentAdmission', { agent: rogueRef }, 'verify-rogue');
    const rogueState = merchantAgentData.parse((await objects.read(rogueRef)).properties);
    assert.equal(rogueState.status, 'rejected');
    assert.equal(rogueState.routable, false);
    assert.match(rogueState.rejectionReason ?? '', /JWS verification failed/i);

    // 3. Stale contract digest merchant fails admission -> rejected & routable=false!
    const staleRef = await apply('RegisterMerchantAgent', {
      id: 'merchant-stale',
      name: 'Stale Bistro',
      agentCardUrl: staleMerchant.agentCardUrl,
      a2aEndpoint: staleMerchant.a2aEndpoint,
      jwksUri: staleMerchant.jwksUri,
    }, 'reg-stale');
    await apply('VerifyMerchantAgentAdmission', { agent: staleRef }, 'verify-stale');
    const staleState = merchantAgentData.parse((await objects.read(staleRef)).properties);
    assert.equal(staleState.status, 'rejected');
    assert.equal(staleState.routable, false);
    assert.match(staleState.rejectionReason ?? '', /Agent Card does not declare pinned/i);

    // 4. Compliant Ed25519 merchant passes hold -> confirm -> cancel -> reconcile admission -> verified & routable=true!
    await apply('VerifyMerchantAgentAdmission', { agent: goodRef }, 'verify-good');
    const verifiedAgent = merchantAgentData.parse((await objects.read(goodRef)).properties);
    assert.equal(verifiedAgent.status, 'verified');
    assert.equal(verifiedAgent.routable, true);
    assert.deepEqual(verifiedAgent.verifiedSteps, ['hold', 'confirm', 'cancel', 'reconcile']);
    assert.ok(verifiedAgent.verificationDigest);

    // 5. Execute live NetTableReservation lifecycle (hold -> confirm -> reconcile -> cancel) on MerchantAgentBooking!
    const bookingRef = await apply('PrepareMerchantAgentBooking', { agent: goodRef, terms: bookingTerms }, 'prep-live-1');
    const offered = merchantAgentBookingData.parse((await objects.read(bookingRef)).properties);
    assert.equal(offered.state, 'offered');
    assert.equal(offered.termsDigest, canonicalTermsDigest(bookingTerms));

    const holdCall = f.model.resolveAction(bookingRef, 'NetTableReservation', 'hold', { commitment: bookingRef });
    await apply(holdCall.action, holdCall.input, 'live-hold');
    assert.equal(merchantAgentBookingData.parse((await objects.read(bookingRef)).properties).state, 'held');

    const confirmCall = f.model.resolveAction(bookingRef, 'NetTableReservation', 'confirm', {
      commitment: bookingRef,
      approval: { termsDigest: offered.termsDigest, approvedAt: new Date().toISOString() },
      contact: { name: 'VIP Guest', phone: 'relay-8888' },
    });
    await apply(confirmCall.action, confirmCall.input, 'live-confirm');
    const confirmed = merchantAgentBookingData.parse((await objects.read(bookingRef)).properties);
    assert.equal(confirmed.state, 'confirmed');
    assert.equal(confirmed.receipts.length, 2);
    assert.equal(confirmed.receipts[1]!.evidence, 'merchant_signed');

    // Verify execution_trace recorded the Ed25519 commitment-receipt verification event atomically!
    const trace = await new ExecutionTrace(f.db, f.metadata).read(f.access, f.model.document.id, { requestId: 'live-confirm' });
    const receiptEvent = trace.events.find(e => e.kind === 'commitment-receipt');
    assert.ok(receiptEvent, 'Confirmed MerchantAgentBooking writes commitment-receipt verification evidence to execution_trace');
    assert.equal(receiptEvent.merchantAgent, goodRef.id);
    assert.equal(receiptEvent.step, 'confirm');
    assert.equal(receiptEvent.termsDigest, offered.termsDigest);
    assert.equal(receiptEvent.keyId, 'key-NanxiangBistro');

    const reconcileCall = f.model.resolveAction(bookingRef, 'NetTableReservation', 'reconcile', { commitment: bookingRef });
    await apply(reconcileCall.action, reconcileCall.input, 'live-reconcile');
    assert.equal(merchantAgentBookingData.parse((await objects.read(bookingRef)).properties).state, 'confirmed');

    const cancelCall = f.model.resolveAction(bookingRef, 'NetTableReservation', 'cancel', {
      commitment: bookingRef,
      reason: 'Customer canceled via EIGOS',
    });
    await apply(cancelCall.action, cancelCall.input, 'live-cancel');
    const canceled = merchantAgentBookingData.parse((await objects.read(bookingRef)).properties);
    assert.equal(canceled.state, 'canceled');
    assert.equal(canceled.receipts.length, 3);
    assert.equal(canceled.receipts[2]!.step, 'cancel');
  } finally {
    await goodMerchant.close();
    await rogueMerchant.close();
    await staleMerchant.close();
    await f.close();
  }
});
