import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  PeerA2AService,
  assertPeerA2AIsolation,
  ensurePeerA2ATables,
  hashPeerSecretToken,
  intersectFreeWindows,
  peerHandleSchema,
  freeWindowSchema,
  approxAreaSchema,
  type VenueCandidate,
} from '../packages/capabilities/peer-a2a/index.js';
import { Access, businessGrants, setGrants, syncAccountGrants } from '../packages/runtime/access.js';
import { Database } from '../packages/runtime/database.js';
import { Objects } from '../packages/runtime/objects.js';
import { assertOwnerIsolation, installOwnerIsolation } from '../packages/runtime/owner-isolation.js';
import {
  coordOrgId,
  coordinationParticipantType,
  coordinationSessionType,
  peerConnectionType,
  peerCoordinationAccountResources,
  peerProfileType,
} from '../packages/ontology/peer-a2a.js';
import { syncPeerCoordinationAccountGrants } from '../packages/solutions/eigos/installation.js';
import { grantVmRuntime } from '../packages/solutions/eigos/vm-role.js';
import { accountGateway, type AccountGateway } from './account-harness.js';
import { fixture } from './fixture.js';

const parseToolJson = (result: { content?: unknown }) =>
  JSON.parse((result.content as { text: string }[])[0]!.text);

async function grantPeerOwners(db: Database, model: Parameters<typeof businessGrants>[0], owners: readonly string[]) {
  const peerGrants = businessGrants(model).filter(
    (g) => g.resource === 'Eigos' || peerCoordinationAccountResources.has(g.resource),
  );
  for (const owner of owners) {
    await setGrants(db, owner, peerGrants);
  }
}

test('Peer A2A handles, consent invariants, privacy schemas, and zero-runtime-DDL', async () => {
  const f = await fixture();
  let nowMs = Date.parse('2026-12-10T08:00:00.000Z');
  const service = new PeerA2AService(f.db, {
    publicUrl: 'https://eigos.example.test',
    allowLoopbackHttp: false,
    now: () => new Date(nowMs),
  });

  try {
    // 1. Handle validation: reserved words, malformed handles, normalization, and uniqueness.
    for (const reserved of ['admin', '@EIGOS', 'system', 'support', 'root', 'api', 'account']) {
      assert.equal(peerHandleSchema.safeParse(reserved).success, false, `Expected reserved handle ${reserved} to fail`);
    }
    assert.equal(peerHandleSchema.safeParse('ab').success, false, 'Handles shorter than 3 chars must fail');
    assert.equal(peerHandleSchema.safeParse('-bad').success, false, 'Handles starting with hyphen must fail');

    const alice = 'owner-alice-001';
    const bob = 'owner-bob-002';
    const eve = 'owner-eve-003';
    const inviteOnlyUser = 'owner-hidden-004';
    await grantPeerOwners(f.db, f.model, [alice, bob, eve, inviteOnlyUser]);

    const aliceProfile = await service.upsertPeerProfile(alice, {
      handle: '@Alice_01',
      displayName: 'Alice Chen',
      defaultArea: { city: 'Shanghai', district: 'Jingan', lat: 31.234567, lng: 121.448912 },
    });
    assert.equal(aliceProfile.handle, 'alice_01');
    assert.equal(aliceProfile.deliveryMode, 'inbox');
    // Coordinates quantized to 2 decimals (~1.1km privacy quantization).
    assert.deepEqual(aliceProfile.defaultArea, {
      city: 'Shanghai',
      district: 'Jingan',
      lat: 31.23,
      lng: 121.45,
    });

    // Plain HTTP endpoint rejected when allowLoopbackHttp is false.
    await assert.rejects(
      () =>
        service.upsertPeerProfile(bob, {
          handle: 'bob',
          displayName: 'Bob Lin',
          a2aEndpointUrl: 'http://127.0.0.1:9999/a2a',
        }),
      /HTTPS/,
    );

    // Duplicate handle rejected.
    await assert.rejects(
      () => service.upsertPeerProfile(bob, { handle: 'ALICE_01', displayName: 'Impostor' }),
      /already taken/,
    );

    await service.upsertPeerProfile(bob, {
      handle: 'bob',
      displayName: 'Bob Lin',
      defaultArea: { city: 'Shanghai', district: 'Xuhui', lat: 31.19234, lng: 121.43678 },
    });
    await service.upsertPeerProfile(eve, {
      handle: 'eve',
      displayName: 'Eve Stranger',
    });
    await service.upsertPeerProfile(inviteOnlyUser, {
      handle: 'stealth_peer',
      displayName: 'Stealth User',
      discoverability: 'invite_link',
    });

    // 2. Privacy schemas strictly reject raw calendar fields & exact street addresses.
    assert.equal(
      freeWindowSchema.safeParse({
        start: '2026-12-12T10:00:00Z',
        end: '2026-12-12T12:00:00Z',
        summary: 'Secret Board Meeting',
      }).success,
      false,
    );
    assert.equal(
      freeWindowSchema.safeParse({
        start: '2026-12-12T10:00:00Z',
        end: '2026-12-12T12:00:00Z',
        title: 'Doctor Appointment',
        attendees: ['boss@corp.test'],
      }).success,
      false,
    );
    assert.equal(
      approxAreaSchema.safeParse({
        city: 'Shanghai',
        street: '1234 Nanjing West Road Apt 901',
      }).success,
      false,
    );

    // 3. Invite-only discoverability prevents direct handle requests (same error as nonexistent handle).
    await assert.rejects(
      () => service.requestPeerConnection(alice, { handle: 'stealth_peer' }),
      /unavailable for direct connection requests/,
    );
    await assert.rejects(
      () => service.requestPeerConnection(alice, { handle: 'does_not_exist' }),
      /unavailable for direct connection requests/,
    );

    // 4. Bidirectional request/accept flow + requester cannot self-accept.
    const reqConn = await service.requestPeerConnection(alice, { handle: 'bob' });
    assert.equal(reqConn.status, 'pending');
    assert.equal(reqConn.requestedByMe, true);

    await assert.rejects(
      () => service.respondPeerConnection(alice, { connectionId: reqConn.id, action: 'accept' }),
      /Only the recipient/,
    );

    // Stranger Eve cannot see Bob or Alice in discovery or invite them.
    assert.deepEqual(await service.discoverPeerAgents(eve), []);
    await assert.rejects(
      () =>
        service.proposeDinnerCoordination(eve, {
          title: 'Spam Dinner',
          city: 'Shanghai',
          candidateWindows: [{ start: '2026-12-12T10:00:00Z', end: '2026-12-12T13:00:00Z' }],
          peerHandles: ['alice_01'],
        }),
      /accepted peer connection is required/,
    );

    const accepted = await service.respondPeerConnection(bob, { connectionId: reqConn.id, action: 'accept' });
    assert.equal(accepted.status, 'accepted');

    // Discovery returns ONLY safe public card fields.
    const alicePeers = await service.discoverPeerAgents(alice, { capability: 'dinner_planning' });
    assert.equal(alicePeers.length, 1);
    assert.deepEqual(alicePeers[0], {
      handle: 'bob',
      displayName: 'Bob Lin',
      sharedCapabilities: ['dinner_planning', 'free_busy_exchange'],
      deliveryMode: 'inbox',
      city: 'Shanghai',
    });
    assert.equal(Object.hasOwn(alicePeers[0]!, 'owner'), false);

    // 5. One-time invite link: hashed in DB, self-redemption rejected, single-use enforced, expiry enforced.
    const invite = await service.createPeerInvite(inviteOnlyUser, { ttlHours: 2 });
    assert.match(invite.inviteUrl, /^https:\/\/eigos\.example\.test\/account\?peer_invite=/);
    const storedInvite = await f.db.query<{ token_hash: string }>(
      `SELECT token_hash FROM ${f.db.schema}.peer_auth_tokens WHERE id = $1 AND token_type = 'invite'`,
      [invite.connectionId],
    );
    assert.equal(storedInvite.rows[0]?.token_hash, hashPeerSecretToken(invite.inviteCode));
    assert.notEqual(storedInvite.rows[0]?.token_hash, invite.inviteCode);

    // Self-redemption rejected.
    await assert.rejects(
      () => service.acceptPeerInvite(inviteOnlyUser, { code: invite.inviteCode }),
      /cannot accept your own/,
    );

    // Alice redeems once -> accepted.
    const redeemed = await service.acceptPeerInvite(alice, { code: invite.inviteCode });
    assert.equal(redeemed.status, 'accepted');
    assert.equal(redeemed.peerHandle, 'stealth_peer');

    // Replay of same one-time code fails.
    await assert.rejects(
      () => service.acceptPeerInvite(eve, { code: invite.inviteCode }),
      /invalid or has already been used/,
    );

    // Expired invite link rejected.
    const expiring = await service.createPeerInvite(alice, { ttlHours: 1 });
    nowMs += 2 * 3600_000;
    await assert.rejects(
      () => service.acceptPeerInvite(eve, { code: expiring.inviteCode }),
      /expired/,
    );

    // Blocked peer cannot be invited to a coordination session.
    await service.respondPeerConnection(alice, { connectionId: accepted.id, action: 'block' });
    await assert.rejects(
      () =>
        service.proposeDinnerCoordination(alice, {
          title: 'Blocked Test',
          city: 'Shanghai',
          candidateWindows: [{ start: '2026-12-12T10:00:00Z', end: '2026-12-12T13:00:00Z' }],
          peerHandles: ['bob'],
        }),
      /accepted peer connection is required/,
    );

    // 6. Zero runtime DDL at request time.
    await f.db.query(`DROP TABLE ${f.db.schema}.peer_auth_tokens`);
    await assert.rejects(
      () => service.createPeerInvite(alice),
      (error: { code?: string }) => error.code === '42P01',
    );
    await ensurePeerA2ATables(f.db);
  } finally {
    await f.close();
  }
});

test('PostgreSQL non-superuser FORCE RLS under vm-role isolates Peer A2A tables with zero recursion', async () => {
  const f = await fixture();
  const role = 'eigos_peer_rls_' + f.schema.slice(-24);
  let restricted: Database | undefined;

  try {
    await f.db.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic-only'`);
    await installOwnerIsolation(f.db);
    await f.db.transaction((client) => grantVmRuntime(f.db, role, client));

    const url = new URL(process.env.EIGOS_TEST_DATABASE_URL!);
    url.username = role;
    restricted = new Database(url.href, f.schema, f.db.runtimeId, url.href, true);

    await assertOwnerIsolation(restricted);
    await assertPeerA2AIsolation(restricted);

    const peerService = new PeerA2AService(restricted, {
      publicUrl: 'https://eigos.example.test',
    });

    const userA = 'rls-owner-a';
    const userB = 'rls-owner-b';
    const userC = 'rls-owner-c';
    await grantPeerOwners(f.db, f.model, [userA, userB, userC]);

    // Without db.withOwner, RLS denies reads & writes completely.
    await assert.rejects(
      () => peerService.upsertPeerProfile(userA, { handle: 'alice', displayName: 'Alice' }),
      /row-level security/,
    );

    // User A, B, C register profiles under their own owner contexts.
    await restricted.withOwner(userA, () =>
      peerService.upsertPeerProfile(userA, { handle: 'alice', displayName: 'Alice' }),
    );
    await restricted.withOwner(userB, () =>
      peerService.upsertPeerProfile(userB, { handle: 'bob', displayName: 'Bob' }),
    );
    await restricted.withOwner(userC, () =>
      peerService.upsertPeerProfile(userC, { handle: 'charlie', displayName: 'Charlie' }),
    );

    // A creates invite & B accepts under restricted VM role (proves zero recursion + RLS pass).
    const invite = await restricted.withOwner(userA, () => peerService.createPeerInvite(userA));
    const conn = await restricted.withOwner(userB, () =>
      peerService.acceptPeerInvite(userB, { code: invite.inviteCode }),
    );
    assert.equal(conn.status, 'accepted');

    // A creates dinner session inviting B.
    const created = await restricted.withOwner(userA, () =>
      peerService.proposeDinnerCoordination(userA, {
        title: 'A+B Private Dinner',
        city: 'Shanghai',
        candidateWindows: [{ start: '2026-12-12T10:00:00Z', end: '2026-12-12T13:00:00Z' }],
        peerHandles: ['bob'],
      }),
    );

    // Uninvited User C sees 0 rows across PeerConnection, CoordinationSession, CoordinationParticipant, peer_auth_tokens, and non-owned PeerProfile!
    await restricted.withOwner(userC, async () => {
      const profiles = await restricted!.query(
        `SELECT owner FROM ${restricted!.schema}.objects WHERE type = $1`,
        [peerProfileType],
      );
      assert.deepEqual(
        profiles.rows.map((r) => r.owner),
        [userC],
        'Uninvited User C must see ONLY its own PeerProfile row',
      );

      const conns = await restricted!.query(
        `SELECT id FROM ${restricted!.schema}.objects WHERE type = $1`,
        [peerConnectionType],
      );
      assert.equal(conns.rowCount, 0, 'Uninvited User C must see 0 PeerConnection rows');

      const sessions = await restricted!.query(
        `SELECT id FROM ${restricted!.schema}.objects WHERE type = $1`,
        [coordinationSessionType],
      );
      assert.equal(sessions.rowCount, 0, 'Uninvited User C must see 0 CoordinationSession rows');

      const participants = await restricted!.query(
        `SELECT id FROM ${restricted!.schema}.objects WHERE type = $1`,
        [coordinationParticipantType],
      );
      assert.equal(participants.rowCount, 0, 'Uninvited User C must see 0 CoordinationParticipant rows');

      const tokens = await restricted!.query(`SELECT id FROM ${restricted!.schema}.peer_auth_tokens`);
      assert.equal(tokens.rowCount, 0, 'Uninvited User C must see 0 peer_auth_tokens rows');

      // Direct SQL tamper attempts by User C affect 0 rows / fail RLS.
      const tamperSession = await restricted!.query(
        `UPDATE ${restricted!.schema}.objects SET properties = properties WHERE type = $1 AND id = $2`,
        [coordinationSessionType, created.session.id],
      );
      assert.equal(tamperSession.rowCount, 0);

      const tamperParticipant = await restricted!.query(
        `UPDATE ${restricted!.schema}.objects SET properties = properties WHERE type = $1 AND properties->>'sessionId' = $2`,
        [coordinationParticipantType, created.session.id],
      );
      assert.equal(tamperParticipant.rowCount, 0);

      // Service-level reads and confirmation attempts by User C fail closed.
      await assert.rejects(() => peerService.getCoordinationSession(userC, created.session.id), /not found/i);
      await assert.rejects(
        () => peerService.confirmCoordinationProposal(userC, { sessionId: created.session.id, termsDigest: '0'.repeat(64) }),
        /not found/i,
      );
    });

    // Participant Bob sees Alice's private fields redacted by native Foundry PSP and cannot edit Alice's hidden properties.
    await restricted.withOwner(userB, async () => {
      const bobBase = await Access.load(restricted!, {
        owner: userB,
        scopes: ['ontology:read', 'ontology:write'],
      });
      const bobOrg = bobBase.forOrganization(coordOrgId(created.session.id));
      const bobGraph = new Objects(restricted!, f.model, bobOrg);
      const linked = await bobGraph.follow(
        { type: coordinationSessionType, id: created.session.id },
        'participants',
        coordinationSessionType,
        20,
      );
      const alicePart = linked.find((p) => p.properties.participantOwner === userA);
      assert.ok(alicePart, 'Bob sees Alice participant metadata inside coord org');
      assert.equal(alicePart.properties.freeWindows, null, 'PSP must redact Alice freeWindows from Bob');
      assert.equal(alicePart.properties.dietaryPrefs, null, 'PSP must redact Alice dietaryPrefs from Bob');
      assert.equal(alicePart.properties.approxArea, null, 'PSP must redact Alice approxArea from Bob');
      await assert.rejects(
        () => bobGraph.edit(alicePart.ref, alicePart.revision, { freeWindows: [] }),
        /Cannot edit a hidden property/,
      );
    });

    // Both Alice and Bob can complete the session cleanly under the restricted VM role.
    const bobReplied = await restricted.withOwner(userB, () =>
      peerService.submitCoordinationResponse(userB, {
        sessionId: created.session.id,
        status: 'responded',
        freeWindows: [{ start: '2026-12-12T10:30:00Z', end: '2026-12-12T13:00:00Z' }],
        dietaryPrefs: { preferredCuisines: ['Sichuan'], maxBudgetMinor: 15_000 },
      }),
    );
    assert.equal(bobReplied.status, 'proposed');
    assert.ok(bobReplied.proposals.length >= 1);
  } finally {
    await restricted?.close();
    await f.db.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`);
    await f.close();
  }
});

test('End-to-end 4-participant dinner negotiation across Inbox, Federated A2A Push (+ fallback), Guest Token, solver, .ics, and Route 1 handoffs', async () => {
  const f = await fixture();
  const receivedA2aPushes: Array<{ method: string; data: Record<string, unknown> }> = [];
  const carolServer = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    receivedA2aPushes.push({
      method: parsed.method,
      data: parsed.params?.message?.parts?.[0]?.data,
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { accepted: true } }));
  });
  carolServer.listen(0, '127.0.0.1');
  await once(carolServer, 'listening');
  const carolPort = (carolServer.address() as AddressInfo).port;

  // Unreachable local server (immediately closed port) for Mode 2 fallback test.
  const deadServer = createHttpServer((_req, res) => res.end());
  deadServer.listen(0, '127.0.0.1');
  await once(deadServer, 'listening');
  const deadPort = (deadServer.address() as AddressInfo).port;
  await new Promise<void>((resolve) => deadServer.close(() => resolve()));

  const fixedNow = new Date('2026-12-10T09:00:00.000Z');
  const venues: VenueCandidate[] = [
    {
      id: 'v-seafood',
      name: 'Harbor Seafood Palace',
      city: 'Shanghai',
      district: 'Huangpu',
      address: '88 Bund East Rd',
      cuisines: ['Seafood', 'Cantonese'],
      allergens: ['shellfish', 'seafood'],
      estimatedPerPersonMinor: 16_000,
      currency: 'CNY',
      rating: 4.9,
      lat: 31.23,
      lng: 121.48,
      provider: 'Amap',
    },
    {
      id: 'v-luxury',
      name: 'Skyline Kaiseki',
      city: 'Shanghai',
      district: 'Jingan',
      address: '1000 West Nanjing Rd',
      cuisines: ['Japanese'],
      allergens: [],
      estimatedPerPersonMinor: 45_000, // Exceeds Bob's 20_000 budget ceiling!
      currency: 'CNY',
      rating: 4.9,
      lat: 31.23,
      lng: 121.45,
      provider: 'TableCheck',
    },
    {
      id: 'v-bistro-central',
      name: 'Jade Sichuan Bistro',
      city: 'Shanghai',
      district: 'Jingan',
      address: '218 Yuyuan Rd',
      cuisines: ['Sichuan', 'Bistro'],
      allergens: ['chili'],
      estimatedPerPersonMinor: 18_000,
      currency: 'CNY',
      rating: 4.8,
      lat: 31.22,
      lng: 121.45,
      provider: 'Amap',
      bookingUrl: 'https://booking.example.test/jade-sichuan',
    },
    {
      id: 'v-yunnan-mid',
      name: 'Cloud Yunnan Kitchen',
      city: 'Shanghai',
      district: 'Xuhui',
      address: '66 Anfu Rd',
      cuisines: ['Yunnan', 'Sichuan'],
      allergens: [],
      estimatedPerPersonMinor: 15_000,
      currency: 'CNY',
      rating: 4.6,
      lat: 31.21,
      lng: 121.44,
      provider: 'Amap',
      bookingUrl: 'https://booking.example.test/cloud-yunnan',
    },
    {
      id: 'v-far-noodle',
      name: 'Suburban Noodle House',
      city: 'Shanghai',
      district: 'Pudong',
      address: '999 Outer Ring Rd',
      cuisines: ['Noodles'],
      allergens: [],
      estimatedPerPersonMinor: 9_000,
      currency: 'CNY',
      rating: 4.2,
      lat: 31.15,
      lng: 121.65,
      provider: 'Amap',
    },
  ];

  const service = new PeerA2AService(f.db, {
    publicUrl: 'https://eigos.example.test',
    allowLoopbackHttp: true,
    venueProvider: async () => venues,
    now: () => fixedNow,
  });

  try {
    const alice = 'e2e-alice';
    const bob = 'e2e-bob';
    const carol = 'e2e-carol';
    const offlinePeer = 'e2e-offline';
    await grantPeerOwners(f.db, f.model, [alice, bob, carol, offlinePeer]);

    await service.upsertPeerProfile(alice, {
      handle: 'alice',
      displayName: 'Alice',
      defaultArea: { city: 'Shanghai', district: 'Jingan', lat: 31.231, lng: 121.451 },
    });
    await service.upsertPeerProfile(bob, {
      handle: 'bob',
      displayName: 'Bob',
    });
    await service.upsertPeerProfile(carol, {
      handle: 'carol',
      displayName: 'Carol',
      a2aEndpointUrl: `http://127.0.0.1:${carolPort}/a2a`,
    });
    await service.upsertPeerProfile(offlinePeer, {
      handle: 'offline_peer',
      displayName: 'Offline Peer',
      a2aEndpointUrl: `http://127.0.0.1:${deadPort}/a2a`,
    });

    // Connect Alice with Bob, Carol, and Offline Peer via one-time invites.
    for (const peer of [bob, carol, offlinePeer]) {
      const inv = await service.createPeerInvite(alice);
      await service.acceptPeerInvite(peer, { code: inv.inviteCode });
    }

    // 1. Verify unreachable Mode 2 endpoint gracefully falls back to Hosted Inbox without failing creation.
    const fallbackResult = await service.proposeDinnerCoordination(alice, {
      title: 'Fallback Push Check',
      city: 'Shanghai',
      candidateWindows: [{ start: '2026-12-14T10:00:00Z', end: '2026-12-14T13:00:00Z' }],
      peerHandles: ['offline_peer'],
    });
    const offlineParticipant = fallbackResult.session.participants.find(
      (p) => p.displayLabel === '@offline_peer',
    );
    assert.equal(offlineParticipant?.deliveryMode, 'a2a_push');
    assert.equal(offlineParticipant?.pushStatus, 'fallback_inbox');

    // 2. Full 4-participant dinner session: Alice (host) + Bob (Mode 1 inbox) + Carol (Mode 2 A2A push) + Dave (external guest token).
    const created = await service.proposeDinnerCoordination(alice, {
      title: 'Friday Team Dinner',
      city: 'Shanghai',
      durationMinutes: 120,
      budgetMinorMin: 10_000,
      budgetMinorMax: 25_000,
      currency: 'CNY',
      candidateWindows: [
        { start: '2026-12-12T10:00:00Z', end: '2026-12-12T15:00:00Z', timeZone: 'Asia/Shanghai' },
        { start: '2026-12-13T10:00:00Z', end: '2026-12-13T14:00:00Z', timeZone: 'Asia/Shanghai' },
      ],
      peerHandles: ['bob', 'carol'],
      guestLabels: ['Dave (External)'],
      hostFreeWindows: [
        { start: '2026-12-12T10:00:00Z', end: '2026-12-12T15:00:00Z', timeZone: 'Asia/Shanghai' },
        { start: '2026-12-13T10:00:00Z', end: '2026-12-13T14:00:00Z', timeZone: 'Asia/Shanghai' },
      ],
      hostDietaryPrefs: {
        preferredCuisines: ['Sichuan', 'Japanese'],
        allergies: ['Peanuts'],
      },
      hostApproxArea: { city: 'Shanghai', district: 'Jingan', lat: 31.234, lng: 121.452 },
    });

    assert.equal(created.session.status, 'collecting');
    assert.equal(created.guestInvites.length, 1);
    const daveInvite = created.guestInvites[0]!;
    assert.match(daveInvite.guestUrl, /^https:\/\/eigos\.example\.test\/c\//);

    // Verify guest token is stored ONLY as SHA-256 hash in PostgreSQL peer_auth_tokens.
    const storedGuest = await f.db.query<{ token_hash: string }>(
      `SELECT token_hash FROM ${f.db.schema}.peer_auth_tokens WHERE participant_id = $1 AND token_type = 'guest'`,
      [daveInvite.participantId],
    );
    assert.equal(storedGuest.rows[0]?.token_hash, hashPeerSecretToken(daveInvite.guestToken));
    assert.notEqual(storedGuest.rows[0]?.token_hash, daveInvite.guestToken);

    // Verify Mode 2 Federated A2A Push was delivered to Carol's endpoint.
    assert.equal(receivedA2aPushes.length, 1);
    assert.equal(receivedA2aPushes[0]?.method, 'SendMessage');
    assert.equal(receivedA2aPushes[0]?.data.kind, 'eigos.peer.coordination_inquiry');
    assert.equal(receivedA2aPushes[0]?.data.sessionId, created.session.id);
    const carolParticipant = created.session.participants.find((p) => p.displayLabel === '@carol');
    assert.equal(carolParticipant?.deliveryMode, 'a2a_push');
    assert.equal(carolParticipant?.pushStatus, 'delivered');

    // Bob polls Mode 1 Hosted Inbox and responds (tighter budget 20_000, free 11:00-14:00 on Dec 12).
    const bobInbox = await service.listPendingCoordinations(bob);
    assert.ok(bobInbox.some((s) => s.id === created.session.id));
    await service.submitCoordinationResponse(bob, {
      sessionId: created.session.id,
      status: 'responded',
      freeWindows: [{ start: '2026-12-12T11:00:00Z', end: '2026-12-12T14:00:00Z', timeZone: 'Asia/Shanghai' }],
      dietaryPrefs: {
        preferredCuisines: ['Sichuan'],
        allergies: ['Seafood'], // Must exclude Harbor Seafood Palace!
        maxBudgetMinor: 20_000, // Must exclude Skyline Kaiseki (45_000)!
      },
      approxArea: { city: 'Shanghai', district: 'Xuhui', lat: 31.198, lng: 121.438 },
    });

    // Carol responds (free 11:30-14:30 on Dec 12).
    await service.submitCoordinationResponse(carol, {
      sessionId: created.session.id,
      status: 'responded',
      freeWindows: [{ start: '2026-12-12T11:30:00Z', end: '2026-12-12T14:30:00Z', timeZone: 'Asia/Shanghai' }],
      dietaryPrefs: {
        preferredCuisines: ['Yunnan', 'Sichuan'],
      },
      approxArea: { city: 'Shanghai', district: 'Huangpu', lat: 31.228, lng: 121.472 },
    });

    // Invalid guest token fails closed.
    await assert.rejects(() => service.readGuestCoordinationByToken('invalid_guest_token_123456'), /invalid/i);

    // Dave reads sanitized guest view (zero private data of other participants) and responds (free 11:30-14:00 on Dec 12).
    const guestInitial = await service.readGuestCoordinationByToken(daveInvite.guestToken);
    assert.equal(guestInitial.sessionId, created.session.id);
    assert.equal(guestInitial.guest.displayLabel, 'Dave (External)');
    assert.equal(guestInitial.participantSummary.length, 4);

    // Dave's response completes all 4 responses -> auto-computes Top-3 proposals!
    const guestProposed = await service.submitGuestCoordinationResponse(daveInvite.guestToken, {
      status: 'responded',
      freeWindows: [{ start: '2026-12-12T11:30:00Z', end: '2026-12-12T14:00:00Z', timeZone: 'Asia/Shanghai' }],
      dietaryPrefs: {
        preferredCuisines: ['Sichuan'],
        exclusions: ['Shellfish'],
      },
      approxArea: { city: 'Shanghai', district: 'Changning', lat: 31.219, lng: 121.422 },
    });

    assert.equal(guestProposed.status, 'proposed');
    assert.equal(guestProposed.proposals.length, 3);

    const top = guestProposed.proposals[0]!;
    // Exact 4-way overlap: 11:30Z -> 13:30Z (120 mins) with 100% attendance!
    assert.equal(top.start, '2026-12-12T11:30:00.000Z');
    assert.equal(top.end, '2026-12-12T13:30:00.000Z');
    assert.equal(top.attendanceCount, 4);
    assert.equal(top.totalParticipants, 4);
    assert.deepEqual(top.missingParticipants, []);

    // Verify allergy & budget filtering: Seafood Palace & Skyline Kaiseki MUST be excluded!
    const proposedVenueNames = guestProposed.proposals.map((p) => p.venue.name);
    assert.ok(!proposedVenueNames.includes('Harbor Seafood Palace'), 'Seafood venue must be filtered out by allergy union');
    assert.ok(!proposedVenueNames.includes('Skyline Kaiseki'), 'Over-budget venue must be filtered out by min budget ceiling');
    // Cloud Yunnan Kitchen matches both Sichuan (4 votes) + Yunnan (1 vote), ahead of Jade Sichuan Bistro and Suburban Noodle House.
    assert.deepEqual(proposedVenueNames, [
      'Cloud Yunnan Kitchen',
      'Jade Sichuan Bistro',
      'Suburban Noodle House',
    ]);
    assert.ok(top.respectedExclusions.includes('Seafood'));
    assert.ok(top.respectedExclusions.includes('Peanuts'));
    assert.ok(top.respectedExclusions.includes('Shellfish'));
    assert.match(top.termsDigest, /^[a-f0-9]{64}$/);
    assert.ok(top.commuteSummary.midpoint);
    assert.equal(top.commuteSummary.participantCount, 4);
    assert.equal(top.commuteSummary.participants.length, 1, 'Viewer sees only their own commute estimate');

    // Mismatched termsDigest must be rejected!
    await assert.rejects(
      () => service.confirmCoordinationProposal(alice, { sessionId: created.session.id, termsDigest: 'f'.repeat(64) }),
      /does not match any active proposal/,
    );

    // Unanimous confirmation across all 4 participants locks session & emits RFC 5545 .ics + Route 1 handoffs!
    const afterAlice = await service.confirmCoordinationProposal(alice, {
      sessionId: created.session.id,
      termsDigest: top.termsDigest,
    });
    assert.equal(afterAlice.status, 'proposed', 'Must stay proposed until all participants confirm');
    assert.equal(afterAlice.icsContent, null);

    await service.confirmCoordinationProposal(bob, { sessionId: created.session.id, termsDigest: top.termsDigest });
    await service.confirmCoordinationProposal(carol, { sessionId: created.session.id, termsDigest: top.termsDigest });

    const finalGuest = await service.confirmGuestCoordinationProposal(daveInvite.guestToken, {
      termsDigest: top.termsDigest,
    });
    assert.equal(finalGuest.status, 'confirmed');
    assert.equal(finalGuest.confirmedProposalIndex, 0);
    assert.equal(finalGuest.confirmedTermsDigest, top.termsDigest);
    assert.ok(finalGuest.icsContent);
    assert.ok(finalGuest.restaurantHandoff);
    assert.equal(finalGuest.restaurantHandoff.venueName, 'Cloud Yunnan Kitchen');
    assert.equal(finalGuest.restaurantHandoff.bookingUrl, 'https://booking.example.test/cloud-yunnan');
    assert.equal(finalGuest.restaurantHandoff.partySize, 4);
    assert.equal(finalGuest.restaurantHandoff.termsDigest, top.termsDigest);
    assert.equal(finalGuest.myRideHandoff?.participantLabel, 'Dave (External)');
    assert.equal(finalGuest.myRideHandoff?.destinationName, 'Cloud Yunnan Kitchen');
    assert.equal(finalGuest.myRideHandoff?.recommendedTool, 'action_BookDidiImmediateRide');

    // Verify host session view derives strictly Alice's own Route 1 DiDi ride handoff (zero peer origins leaked) and valid RFC 5545 .ics!
    const finalHost = await service.getCoordinationSession(alice, created.session.id);
    assert.equal(finalHost.status, 'confirmed');
    assert.equal(finalHost.handoffs?.rides.length, 1);
    assert.equal(finalHost.handoffs?.rides[0]?.participantId, finalHost.myParticipantId);
    const ics = finalHost.icsContent!;
    assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n'));
    assert.ok(ics.includes('BEGIN:VEVENT\r\n'));
    assert.ok(ics.includes(`UID:${created.session.id}@eigos.mandonothing.com\r\n`));
    assert.ok(ics.includes('DTSTART:20261212T113000Z\r\n'));
    assert.ok(ics.includes('DTEND:20261212T133000Z\r\n'));
    assert.ok(ics.includes('END:VEVENT\r\nEND:VCALENDAR\r\n'));
    // Unfold RFC 5545 lines and verify termsDigest is present and no physical line exceeds 75 octets!
    for (const line of ics.split('\r\n')) {
      assert.ok(Buffer.byteLength(line, 'utf8') <= 75, `ICS line exceeds 75 octets: ${line}`);
    }
    const unfolded = ics.replace(/\r\n /g, '');
    assert.ok(unfolded.includes(`Terms Digest: ${top.termsDigest}`));

    // Partial overlap solver verification: when no 100% slot exists, returns highest-attendance slot with explicit missingParticipants.
    const partialSlots = intersectFreeWindows(
      [{ start: '2026-12-15T10:00:00Z', end: '2026-12-15T14:00:00Z' }],
      [
        {
          id: 'p1',
          displayLabel: '@a',
          role: 'host',
          declined: false,
          freeWindows: [{ start: '2026-12-15T10:00:00Z', end: '2026-12-15T12:00:00Z' }],
          dietaryPrefs: null,
          approxArea: null,
        },
        {
          id: 'p2',
          displayLabel: '@b',
          role: 'peer',
          declined: false,
          freeWindows: [{ start: '2026-12-15T10:00:00Z', end: '2026-12-15T12:00:00Z' }],
          dietaryPrefs: null,
          approxArea: null,
        },
        {
          id: 'p3',
          displayLabel: '@c',
          role: 'peer',
          declined: false,
          freeWindows: [{ start: '2026-12-15T12:00:00Z', end: '2026-12-15T14:00:00Z' }],
          dietaryPrefs: null,
          approxArea: null,
        },
      ],
      120,
    );
    assert.equal(partialSlots[0]?.attendanceCount, 2);
    assert.deepEqual(partialSlots[0]?.missingLabels, ['@c']);
  } finally {
    await new Promise<void>((resolve) => carolServer.close(() => resolve()));
    await f.close();
  }
});

test('Live MCP HTTP /mcp peer_* tools and /.well-known/agent-card.json peerCoordination skill', async () => {
  const f = await fixture();
  let g: AccountGateway | undefined;
  const clients: Client[] = [];

  try {
    g = await accountGateway(f, { signup: 'invite' });
    await syncAccountGrants(f.db, f.model);
    await syncPeerCoordinationAccountGrants(f.db, f.model);

    // 1. /.well-known/agent-card.json advertises peerCoordination skill.
    const cardRes = await g.call('/.well-known/agent-card.json');
    assert.equal(cardRes.status, 200);
    const card = await cardRes.json();
    const peerSkill = (card.skills as Array<{ id: string; name: string }>).find(
      (s) => s.id === 'peerCoordination',
    );
    assert.ok(peerSkill, 'AgentCard must advertise peerCoordination skill');

    // 2. Provision two distinct Beta member accounts (Alice & Bob) with portable eigos_agent_* tokens.
    const issueAgentToken = async (sub: string, email: string) => {
      const session = await g!.login(sub, email);
      const code = await g!.accounts.invite(email, 24);
      assert.equal(
        (await g!.form('activate', session.cookie, new URLSearchParams({ code }))).headers.get('location'),
        '/account',
      );
      const tokenRes = await g!.form('agent-token', session.cookie);
      const flash = tokenRes.headers
        .getSetCookie()
        .find((v) => v.startsWith('__Host-eigos-account-token='))
        ?.split(';')[0];
      assert(flash);
      const pageRes = await fetch(`${g!.url}/account`, {
        headers: { Cookie: `${session.cookie}; ${flash}` },
      });
      const html = await pageRes.text();
      const match = html.match(/id="agent-token" readonly value="(eigos_agent_[A-Za-z0-9_-]{43})"/);
      assert(match?.[1]);
      return { token: match[1], cookie: session.cookie };
    };

    const alice = await issueAgentToken('mcp-alice', 'mcp-alice@example.test');
    const bob = await issueAgentToken('mcp-bob', 'mcp-bob@example.test');

    const connectMcp = async (token: string) => {
      const client = new Client({ name: 'peer-pa', version: '1.0.0' });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${g!.url}/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      );
      return client;
    };

    const aliceMcp = await connectMcp(alice.token);
    const bobMcp = await connectMcp(bob.token);

    // 3. Verify all 12 peer_* tools are listed with valid JSON Schemas on /mcp.
    const listed = await aliceMcp.listTools();
    const toolNames = new Set(listed.tools.map((t) => t.name));
    for (const required of [
      'peer_register_profile',
      'peer_create_invite',
      'peer_accept_invite',
      'peer_request_connection',
      'peer_respond_connection',
      'peer_discover_agents',
      'peer_propose_dinner',
      'peer_list_coordinations',
      'peer_respond_coordination',
      'peer_compute_proposals',
      'peer_confirm_coordination',
      'peer_cancel_coordination',
    ]) {
      assert.ok(toolNames.has(required), `Missing expected MCP tool ${required}`);
    }

    // 4. End-to-end live MCP HTTP coordination between Alice & Bob!
    const regAlice = await aliceMcp.callTool({
      name: 'peer_register_profile',
      arguments: { handle: 'sonic', displayName: 'Sonic Alice' },
    });
    assert.equal(regAlice.isError, undefined, JSON.stringify(regAlice));
    assert.equal(parseToolJson(regAlice).handle, 'sonic');

    const regBob = await bobMcp.callTool({
      name: 'peer_register_profile',
      arguments: { handle: 'tails', displayName: 'Tails Bob' },
    });
    assert.equal(regBob.isError, undefined, JSON.stringify(regBob));

    const invRes = await aliceMcp.callTool({ name: 'peer_create_invite', arguments: {} });
    assert.equal(invRes.isError, undefined, JSON.stringify(invRes));
    const inviteCode = parseToolJson(invRes).inviteCode as string;

    const accRes = await bobMcp.callTool({
      name: 'peer_accept_invite',
      arguments: { code: inviteCode },
    });
    assert.equal(accRes.isError, undefined, JSON.stringify(accRes));
    assert.equal(parseToolJson(accRes).status, 'accepted');

    const discRes = await aliceMcp.callTool({ name: 'peer_discover_agents', arguments: {} });
    assert.equal(discRes.isError, undefined, JSON.stringify(discRes));
    const discovered = parseToolJson(discRes);
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].handle, 'tails');

    const proposeRes = await aliceMcp.callTool({
      name: 'peer_propose_dinner',
      arguments: {
        title: 'Live MCP Dinner',
        city: 'Shanghai',
        candidateWindows: [{ start: '2026-12-18T11:00:00Z', end: '2026-12-18T14:00:00Z', timeZone: 'Asia/Shanghai' }],
        peerHandles: ['tails'],
        venueCandidates: [
          {
            id: 'mcp-venue-1',
            name: 'Lotus Garden',
            city: 'Shanghai',
            district: 'Jingan',
            cuisines: ['Cantonese'],
            estimatedPerPersonMinor: 16_000,
            currency: 'CNY',
            rating: 4.7,
            lat: 31.23,
            lng: 121.45,
          },
        ],
      },
    });
    assert.equal(proposeRes.isError, undefined, JSON.stringify(proposeRes));
    const sessionId = parseToolJson(proposeRes).session.id as string;

    // Bob lists inbox & responds.
    const inboxRes = await bobMcp.callTool({ name: 'peer_list_coordinations', arguments: {} });
    assert.equal(inboxRes.isError, undefined);
    assert.ok(parseToolJson(inboxRes).some((s: { id: string }) => s.id === sessionId));

    const respondRes = await bobMcp.callTool({
      name: 'peer_respond_coordination',
      arguments: {
        sessionId,
        status: 'responded',
        freeWindows: [{ start: '2026-12-18T11:00:00Z', end: '2026-12-18T13:30:00Z', timeZone: 'Asia/Shanghai' }],
        dietaryPrefs: { preferredCuisines: ['Cantonese'] },
      },
    });
    assert.equal(respondRes.isError, undefined, JSON.stringify(respondRes));
    const proposedSession = parseToolJson(respondRes);
    assert.equal(proposedSession.status, 'proposed');
    const termsDigest = proposedSession.proposals[0].termsDigest as string;

    // Both confirm -> locked with .ics and Route 1 handoffs!
    await aliceMcp.callTool({
      name: 'peer_confirm_coordination',
      arguments: { sessionId, termsDigest },
    });
    const bobConfirm = await bobMcp.callTool({
      name: 'peer_confirm_coordination',
      arguments: { sessionId, termsDigest },
    });
    assert.equal(bobConfirm.isError, undefined, JSON.stringify(bobConfirm));
    const confirmed = parseToolJson(bobConfirm);
    assert.equal(confirmed.status, 'confirmed');
    assert.ok(confirmed.icsContent.includes('BEGIN:VCALENDAR'));
    assert.equal(confirmed.handoffs.restaurant.venueName, 'Lotus Garden');
    assert.equal(confirmed.handoffs.rides.length, 1, 'Viewer sees strictly their own ride handoff');
    assert.equal(confirmed.handoffs.rides[0].participantId, confirmed.myParticipantId);

    // Create a second session and verify host-only cancel via MCP.
    const cancelTarget = parseToolJson(
      await aliceMcp.callTool({
        name: 'peer_propose_dinner',
        arguments: {
          title: 'Cancelable Dinner',
          city: 'Shanghai',
          candidateWindows: [{ start: '2026-12-19T11:00:00Z', end: '2026-12-19T14:00:00Z' }],
          peerHandles: ['tails'],
        },
      }),
    ).session.id as string;

    const bobCancelDenied = await bobMcp.callTool({
      name: 'peer_cancel_coordination',
      arguments: { sessionId: cancelTarget },
    });
    assert.equal(bobCancelDenied.isError, true);

    const aliceCanceled = await aliceMcp.callTool({
      name: 'peer_cancel_coordination',
      arguments: { sessionId: cancelTarget, reason: 'Schedule shifted' },
    });
    assert.equal(aliceCanceled.isError, undefined);
    assert.equal(parseToolJson(aliceCanceled).status, 'canceled');
  } finally {
    await Promise.allSettled(clients.map((c) => c.close()));
    await g?.close();
    await f.close();
  }
});
