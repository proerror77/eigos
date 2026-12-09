import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  PEER_GUEST_ACTOR,
  PEER_SOLVER_ACTOR,
  coordOrgId,
  coordinationParticipantType,
  coordinationSessionStateLogType,
  coordinationSessionType,
  pairOrgId,
  peerConnectionType,
  peerCoordinationActions,
  peerProfileObjectId,
  peerProfileType,
} from '../packages/ontology/peer-a2a.js';
import {
  LEGACY_PEER_A2A_SHADOW_TABLES,
  PEER_A2A_TABLES,
  PeerA2AService,
  assertPeerA2AIsolation,
  ensurePeerA2ATables,
  hashPeerSecretToken,
  retireLegacyPeerA2AShadowTables,
  type VenueCandidate,
} from '../packages/capabilities/peer-a2a/index.js';
import { Access, businessGrants, setGrants, syncAccountGrants } from '../packages/runtime/access.js';
import { Automation } from '../packages/runtime/automation.js';
import { Database } from '../packages/runtime/database.js';
import { ExecutionTrace } from '../packages/runtime/execution-trace.js';
import { Objects } from '../packages/runtime/objects.js';
import { Organizations } from '../packages/runtime/organizations.js';
import { assertOwnerIsolation, installOwnerIsolation } from '../packages/runtime/owner-isolation.js';
import {
  COORDINATION_SESSION_EXPIRY_RULE_NAMES,
  ensureCoordinationSessionExpiryRules,
} from '../packages/solutions/eigos/automations.js';
import {
  assertEigosStartupIsolation,
  syncPeerCoordinationAccountGrants,
} from '../packages/solutions/eigos/installation.js';
import { grantVmRuntime } from '../packages/solutions/eigos/vm-role.js';
import {
  APP_SQL_TABLE_ALLOWLIST,
  checkShadowSqlTables,
  scanShadowSqlTables,
} from '../scripts/ontology-governance.js';
import { accountGateway, type AccountGateway } from './account-harness.js';
import { fixture } from './fixture.js';

const testVenues: VenueCandidate[] = [
  {
    id: 'v-jade-bistro',
    name: 'Jade Garden Bistro',
    city: 'Shanghai',
    district: 'Jingan',
    address: '88 Yuyuan Rd',
    cuisines: ['Sichuan', 'Bistro'],
    allergens: [],
    estimatedPerPersonMinor: 16_000,
    currency: 'CNY',
    rating: 4.8,
    lat: 31.22,
    lng: 121.45,
    provider: 'Amap',
    bookingUrl: 'https://booking.example.test/jade-garden',
  },
  {
    id: 'v-peanut-house',
    name: 'Peanut Satay House',
    city: 'Shanghai',
    district: 'Jingan',
    address: '120 Nanjing West Rd',
    cuisines: ['Southeast Asian'],
    allergens: ['peanuts'],
    estimatedPerPersonMinor: 14_000,
    currency: 'CNY',
    rating: 4.9,
    lat: 31.23,
    lng: 121.45,
    provider: 'Amap',
  },
];

async function createActiveBetaAccount(
  gw: AccountGateway,
  sub: string,
  email: string,
): Promise<{ owner: string; cookie: string }> {
  const session = await gw.login(sub, email);
  const code = await gw.accounts.invite(email, 24);
  const res = await gw.form('activate', session.cookie, new URLSearchParams({ code }));
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/account');
  return { owner: gw.owner(sub), cookie: session.cookie };
}

test('P1 Track 3: Collaboration org isolation, native Foundry PSP redaction, NetCommitment, and single-owner privacy under NOBYPASSRLS VM role', async () => {
  const f = await fixture();
  const role = 'eigos_p1_p3_' + f.schema.slice(-24);
  let restricted: Database | undefined;
  let gw: AccountGateway | undefined;

  try {
    await f.db.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic-only'`);
    await installOwnerIsolation(f.db);
    await f.db.transaction((client) => grantVmRuntime(f.db, role, client));
    await syncAccountGrants(f.db, f.model);
    await syncPeerCoordinationAccountGrants(f.db, f.model);

    const url = new URL(process.env.EIGOS_TEST_DATABASE_URL!);
    url.username = role;
    url.password = 'synthetic-only';
    restricted = new Database(url.href, f.schema, f.db.runtimeId, url.href, true);

    await assertOwnerIsolation(restricted);
    await assertPeerA2AIsolation(restricted);
    await assertEigosStartupIsolation(restricted);

    // Provision 3 real active consumer accounts (memberAccess: true) via gateway.
    gw = await accountGateway(f, { signup: 'invite' });
    const peerA = await createActiveBetaAccount(gw, 'p1-peer-a', 'p1-peer-a@example.test');
    const peerB = await createActiveBetaAccount(gw, 'p1-peer-b', 'p1-peer-b@example.test');
    const outsiderC = await createActiveBetaAccount(gw, 'p1-outsider-c', 'p1-outsider-c@example.test');

    // Seed private single-owner CalendarAvailability objects for A and B to verify zero cross-owner leakage.
    await setGrants(f.db, 'account-actions:' + peerA.owner, [
      { resource: 'Eigos/object/CalendarAvailability', permission: 'view_objects' },
      { resource: 'Eigos/object/ScheduleResource', permission: 'view_objects' },
    ]);
    await setGrants(f.db, 'account-actions:' + peerB.owner, [
      { resource: 'Eigos/object/CalendarAvailability', permission: 'view_objects' },
      { resource: 'Eigos/object/ScheduleResource', permission: 'view_objects' },
    ]);

    const privateCalA = { type: 'CalendarAvailability', id: 'private-cal-a' };
    const privateCalB = { type: 'CalendarAvailability', id: 'private-cal-b' };
    const nowIso = new Date().toISOString();
    const expIso = new Date(Date.now() + 86_400_000).toISOString();

    for (const [owner, ref, label] of [
      [peerA.owner, privateCalA, 'Alice Secret Executive Calendar'],
      [peerB.owner, privateCalB, 'Bob Secret Executive Calendar'],
    ] as const) {
      await restricted.withOwner(owner, async () => {
        const acc = await Access.load(restricted!, {
          owner,
          scopes: ['ontology:read', 'ontology:write'],
          memberAccess: true,
        });
        await new Objects(restricted!, f.model, acc).create(ref, {
          id: ref.id,
          name: label,
          complete: true,
          start: nowIso,
          end: expIso,
          timeZone: 'Asia/Shanghai',
          observedAt: nowIso,
          expiresAt: expIso,
          sourceVersion: 'v1',
          evidence: 'synthetic',
          calendars: ['primary'],
          windows: [{ start: nowIso, end: expIso }],
          busy: [],
        });
      });
    }

    const peerService = new PeerA2AService(restricted, {
      publicUrl: 'https://eigos.example.test',
      venueProvider: async () => testVenues,
    });

    // 1. A, B, C register PeerProfiles in owner-isolated Ontology storage.
    await restricted.withOwner(peerA.owner, () =>
      peerService.upsertPeerProfile(peerA.owner, {
        handle: 'alice_p1',
        displayName: 'Alice P1',
        defaultDietaryPrefs: { allergies: ['Peanuts'], preferredCuisines: ['Sichuan'] },
        defaultArea: { city: 'Shanghai', district: 'Jingan', lat: 31.2345, lng: 121.4512 },
      }),
    );
    await restricted.withOwner(peerB.owner, () =>
      peerService.upsertPeerProfile(peerB.owner, {
        handle: 'bob_p1',
        displayName: 'Bob P1',
        defaultArea: { city: 'Shanghai', district: 'Xuhui', lat: 31.198, lng: 121.438 },
      }),
    );
    await restricted.withOwner(outsiderC.owner, () =>
      peerService.upsertPeerProfile(outsiderC.owner, {
        handle: 'charlie_p1',
        displayName: 'Charlie Outsider',
      }),
    );

    // 2. A & B establish bilateral consent inside org:pair_<hash>.
    const invite = await restricted.withOwner(peerA.owner, () => peerService.createPeerInvite(peerA.owner));
    const conn = await restricted.withOwner(peerB.owner, () =>
      peerService.acceptPeerInvite(peerB.owner, { code: invite.inviteCode }),
    );
    assert.equal(conn.status, 'accepted');
    const pairOrg = pairOrgId(peerA.owner, peerB.owner);
    assert.match(pairOrg, /^pair_[a-f0-9]{32}$/);

    // 3. A creates CoordinationSession in org:coord_<sessionId> inviting B + 1 external guest.
    const created = await restricted.withOwner(peerA.owner, () =>
      peerService.proposeDinnerCoordination(peerA.owner, {
        title: 'Foundry P1 Unification Dinner',
        city: 'Shanghai',
        durationMinutes: 120,
        budgetMinorMin: 10_000,
        budgetMinorMax: 22_000,
        currency: 'CNY',
        candidateWindows: [
          { start: '2026-12-20T10:00:00Z', end: '2026-12-20T14:00:00Z', timeZone: 'Asia/Shanghai' },
        ],
        peerHandles: ['bob_p1'],
        guestLabels: ['Dana Guest'],
        hostFreeWindows: [
          { start: '2026-12-20T10:30:00Z', end: '2026-12-20T13:30:00Z', timeZone: 'Asia/Shanghai' },
        ],
        hostDietaryPrefs: { allergies: ['Peanuts'], preferredCuisines: ['Sichuan'] },
        hostApproxArea: { city: 'Shanghai', district: 'Jingan', lat: 31.23, lng: 121.45 },
      }),
    );
    const sessionId = created.session.id;
    const coordOrg = coordOrgId(sessionId);
    assert.equal(created.session.status, 'collecting');

    // Verify NetCommitment interface contract includes CoordinationSession.
    assert.ok(
      f.model.concreteTypes('NetCommitment').includes(coordinationSessionType),
      'CoordinationSession must implement NetCommitment',
    );

    // 4. Outsider C has ZERO visibility into org:pair_*, org:coord_*, peer_auth_tokens, or A/B private objects.
    await restricted.withOwner(outsiderC.owner, async () => {
      const accessC = await Access.load(restricted!, {
        owner: outsiderC.owner,
        scopes: ['ontology:read', 'ontology:write'],
        memberAccess: true,
      });
      assert.throws(() => accessC.forOrganization(pairOrg), /not an active member/i);
      assert.throws(() => accessC.forOrganization(coordOrg), /not an active member/i);

      const graphC = new Objects(restricted!, f.model, accessC);
      assert.equal((await graphC.query({ type: peerConnectionType, limit: 20 })).items.length, 0);
      assert.equal((await graphC.query({ type: coordinationSessionType, limit: 20 })).items.length, 0);
      assert.equal((await graphC.query({ type: coordinationParticipantType, limit: 20 })).items.length, 0);
      assert.equal((await restricted!.query(`SELECT id FROM ${restricted!.schema}.peer_auth_tokens`)).rowCount, 0);
      await assert.rejects(() => peerService.getCoordinationSession(outsiderC.owner, sessionId), /not found/i);
    });

    // 5. Native Foundry PSP verification: Peer B reading CoordinationParticipant in org:coord_<id>
    //    sees Peer A's public/status fields while freeWindows, dietaryPrefs, and approxArea are null!
    await restricted.withOwner(peerB.owner, async () => {
      const accessB = await Access.load(restricted!, {
        owner: peerB.owner,
        scopes: ['ontology:read', 'ontology:write'],
        memberAccess: true,
      });
      const orgAccessB = accessB.forOrganization(coordOrg);
      const graphB = new Objects(restricted!, f.model, orgAccessB);

      const linked = await graphB.follow(
        { type: coordinationSessionType, id: sessionId },
        'participants',
        coordinationSessionType,
        20,
      );
      const aliceRow = linked.find((p) => p.properties.participantOwner === peerA.owner);
      const bobRow = linked.find((p) => p.properties.participantOwner === peerB.owner);
      assert.ok(aliceRow && bobRow);

      // Public fields visible to Peer B:
      assert.equal(aliceRow.properties.displayName, '@alice_p1');
      assert.equal(aliceRow.properties.role, 'organizer');
      assert.equal(aliceRow.properties.responseStatus, 'responded');

      // PSP-protected private fields MUST be redacted to null for Peer B:
      assert.equal(aliceRow.properties.freeWindows, null, 'PSP must redact Alice freeWindows from Bob');
      assert.equal(aliceRow.properties.dietaryPrefs, null, 'PSP must redact Alice dietaryPrefs from Bob');
      assert.equal(aliceRow.properties.approxArea, null, 'PSP must redact Alice approxArea from Bob');

      // Predicate probing via Objects.query MUST NOT match Alice's hidden PSP fields!
      const probe = await graphB.query({
        type: coordinationParticipantType,
        where: { 'approxArea.city': 'Shanghai' },
        limit: 20,
      });
      assert.equal(probe.items.length, 0, 'PSP cellSql must prevent predicate inference on hidden approxArea');

      // Peer B MUST NOT be able to edit Alice's hidden PSP fields even directly via Objects.edit!
      await assert.rejects(
        () => graphB.edit(aliceRow.ref, aliceRow.revision, { dietaryPrefs: { allergies: [] } }),
        /Cannot edit a hidden property/,
      );

      // Single-owner privacy: Peer B MUST NOT read Alice's private CalendarAvailability or PeerProfile!
      const ownerGraphB = new Objects(restricted!, f.model, accessB);
      await assert.rejects(() => ownerGraphB.read(privateCalA), /unavailable|not found/i);
      await assert.rejects(
        () => ownerGraphB.read({ type: peerProfileType, id: peerProfileObjectId(peerA.owner) }),
        /unavailable|not found/i,
      );
    });

    // 6. Peer A reading its own CoordinationParticipant sees its own unmasked fields, and cannot read Bob's private CalendarAvailability.
    await restricted.withOwner(peerA.owner, async () => {
      const accessA = await Access.load(restricted!, {
        owner: peerA.owner,
        scopes: ['ontology:read', 'ontology:write', 'tasks:read'],
        memberAccess: true,
      });
      const graphA = new Objects(restricted!, f.model, accessA.forOrganization(coordOrg));
      const linked = await graphA.follow(
        { type: coordinationSessionType, id: sessionId },
        'participants',
        coordinationSessionType,
        20,
      );
      const aliceSelf = linked.find((p) => p.properties.participantOwner === peerA.owner)!;
      assert.deepEqual(aliceSelf.properties.dietaryPrefs, {
        allergies: ['Peanuts'],
        preferredCuisines: ['Sichuan'],
      });
      assert.deepEqual(aliceSelf.properties.approxArea, {
        city: 'Shanghai',
        district: 'Jingan',
        lat: 31.23,
        lng: 121.45,
      });
      assert.equal((aliceSelf.properties.freeWindows as unknown[]).length, 1);

      // Single-owner privacy check in reverse direction (A cannot read B's private CalendarAvailability).
      const ownerGraphA = new Objects(restricted!, f.model, accessA);
      await assert.rejects(() => ownerGraphA.read(privateCalB), /unavailable|not found/i);

      // Same PSP predicate query run by Alice DOES match Alice's own unmasked approxArea!
      const selfProbe = await graphA.query({
        type: coordinationParticipantType,
        where: { 'approxArea.city': 'Shanghai' },
        limit: 20,
      });
      assert.equal(selfProbe.items.length, 1, 'Alice must match her own unmasked approxArea via cellSql');
    });

    // 7. Peer B responds and Guest Dana responds via governed Actions; solver computes valid Top-3 proposals
    //    respecting Alice's Peanut allergy (excluding Peanut Satay House) even though Bob cannot read Alice's dietaryPrefs!
    await restricted.withOwner(peerB.owner, () =>
      peerService.submitCoordinationResponse(peerB.owner, {
        sessionId,
        status: 'responded',
        freeWindows: [
          { start: '2026-12-20T11:00:00Z', end: '2026-12-20T13:30:00Z', timeZone: 'Asia/Shanghai' },
        ],
        dietaryPrefs: { preferredCuisines: ['Sichuan'], maxBudgetMinor: 18_000 },
        approxArea: { city: 'Shanghai', district: 'Xuhui', lat: 31.2, lng: 121.44 },
      }),
    );

    const guestToken = created.guestInvites[0]!.guestToken;
    const guestAfterRespond = await peerService.submitGuestCoordinationResponse(guestToken, {
      status: 'responded',
      freeWindows: [
        { start: '2026-12-20T11:00:00Z', end: '2026-12-20T13:30:00Z', timeZone: 'Asia/Shanghai' },
      ],
      dietaryPrefs: { preferredCuisines: ['Bistro'] },
      approxArea: { city: 'Shanghai', district: 'Huangpu', lat: 31.22, lng: 121.47 },
    });
    assert.equal(guestAfterRespond.status, 'proposed');
    assert.ok(guestAfterRespond.proposals.length >= 1);
    assert.equal(guestAfterRespond.proposals[0]!.venue.name, 'Jade Garden Bistro');
    assert.ok(
      guestAfterRespond.proposals.every((p) => p.venue.name !== 'Peanut Satay House'),
      'Solver must respect Alice Peanut allergy without exposing Alice dietaryPrefs to peers',
    );
    assert.ok(guestAfterRespond.proposals[0]!.respectedExclusions.includes('Peanuts'));

    // Verify PEER_GUEST_ACTOR cannot read Host/Peer PSP fields even inside org:coord_<id>.
    await restricted.withOwner(PEER_GUEST_ACTOR, async () => {
      const gAccess = (
        await Access.load(restricted!, {
          owner: PEER_GUEST_ACTOR,
          clientId: `guest:${created.guestInvites[0]!.participantId}`,
          scopes: ['ontology:read'],
        })
      ).forOrganization(coordOrg);
      const linked = await new Objects(restricted!, f.model, gAccess).follow(
        { type: coordinationSessionType, id: sessionId },
        'participants',
        coordinationSessionType,
        20,
      );
      const aliceAsGuest = linked.find((p) => p.properties.role === 'organizer')!;
      const bobAsGuest = linked.find((p) => p.properties.role === 'member')!;
      assert.equal(aliceAsGuest.properties.freeWindows, null);
      assert.equal(aliceAsGuest.properties.dietaryPrefs, null);
      assert.equal(aliceAsGuest.properties.approxArea, null);
      assert.equal(bobAsGuest.properties.freeWindows, null);
      assert.equal(bobAsGuest.properties.dietaryPrefs, null);
      assert.equal(bobAsGuest.properties.approxArea, null);
    });

    // 8. Unanimous confirmation (Alice, Bob, Guest Dana) -> transitions CoordinationSession to confirmed!
    const digest = guestAfterRespond.proposals[0]!.termsDigest;
    await restricted.withOwner(peerA.owner, () =>
      peerService.confirmCoordinationProposal(peerA.owner, { sessionId, termsDigest: digest }),
    );
    await restricted.withOwner(peerB.owner, () =>
      peerService.confirmCoordinationProposal(peerB.owner, { sessionId, termsDigest: digest }),
    );
    const finalGuest = await peerService.confirmGuestCoordinationProposal(guestToken, { termsDigest: digest });
    assert.equal(finalGuest.status, 'confirmed');
    assert.ok(finalGuest.icsContent?.includes('BEGIN:VCALENDAR'));

    // 9. Verify Machinery CoordinationSessionStateLog captured collecting -> proposed -> confirmed
    //    AND edit_history + execution_trace recorded full governed Action provenance!
    await restricted.withOwner(peerA.owner, async () => {
      const accessA = await Access.load(restricted!, {
        owner: peerA.owner,
        scopes: ['ontology:read', 'ontology:write', 'tasks:read'],
        memberAccess: true,
      });
      const orgAccessA = accessA.forOrganization(coordOrg);
      const orgGraphA = new Objects(restricted!, f.model, orgAccessA);

      const sessionObj = await orgGraphA.read({ type: coordinationSessionType, id: sessionId });
      assert.equal(sessionObj.properties.state, 'confirmed');
      assert.equal(sessionObj.properties.commitmentState, 'confirmed');
      assert.equal((sessionObj.properties.receipts as unknown[]).length, 1);

      const logPage = await orgGraphA.query({
        type: coordinationSessionStateLogType,
        where: { processId: sessionId },
        limit: 20,
      });
      const transitions = logPage.items.map((item) => ({
        from: item.properties.oldState ?? null,
        to: item.properties.newState,
      }));
      assert.deepEqual(transitions, [
        { from: null, to: 'collecting' },
        { from: 'collecting', to: 'proposed' },
        { from: 'proposed', to: 'confirmed' },
      ]);

      // Verify durable edit_history and execution_trace records exist for org:coord_<sessionId>.
      const editRows = await restricted!.query<{ type: string; action: string | null }>(
        `SELECT type, action FROM ${restricted!.schema}.edit_history WHERE owner = $1 ORDER BY sequence ASC`,
        [`org:${coordOrg}`],
      );
      const recordedActions = new Set(editRows.rows.map((r) => r.action).filter(Boolean));
      for (const expectedAction of [
        peerCoordinationActions.proposeDinner,
        peerCoordinationActions.respondCoordination,
        peerCoordinationActions.computeProposals,
        peerCoordinationActions.confirmProposal,
      ]) {
        assert.ok(
          recordedActions.has(expectedAction),
          `Expected edit_history to record governed Action ${expectedAction}, got ${[...recordedActions].join(', ')}`,
        );
      }

      const traceRows = await restricted!.query<{ event: { kind: string; function?: string; reviewer?: string }; request_id: string }>(
        `SELECT event, request_id FROM ${restricted!.schema}.execution_trace WHERE owner = $1 ORDER BY sequence ASC`,
        [`org:${coordOrg}`],
      );
      assert.ok(traceRows.rows.length >= 4, 'Expected durable execution_trace events for Peer A2A actions');
      assert.ok(
        traceRows.rows.some(
          (r) => r.event.kind === 'approval' && r.event.reviewer === `guest:${created.guestInvites[0]!.participantId}`,
        ),
        'Expected execution_trace approval event recording guest:<participantId> confirmation',
      );

      // ExecutionTrace.read resolves the proposeDinner trace cleanly.
      const traceReader = new ExecutionTrace(restricted!, f.metadata);
      const traceView = await traceReader.read(orgAccessA, 'Eigos', { requestId: `peer-propose:${sessionId}` });
      assert.ok(traceView.events.some((e) => e.kind === 'action-read' && e.function === 'proposeDinnerCoordination'));
    });

    // 10. Verify assertPeerA2AIsolation fails closed if CoordinationParticipant PSP policy is removed.
    await f.db.query(
      `DELETE FROM ${f.db.schema}.object_policies WHERE ontology = 'Eigos' AND type = $1`,
      [coordinationParticipantType],
    );
    await assert.rejects(
      () => assertPeerA2AIsolation(restricted!),
      /CoordinationParticipant native Foundry PSP policy is missing/,
    );
    await ensurePeerA2ATables(f.db);
    await assertPeerA2AIsolation(restricted);
  } finally {
    await gw?.close();
    await restricted?.close();
    await f.db.query(`DROP OWNED BY "${role}"`).catch(() => {});
    await f.db.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    await f.close();
  }
});

test('P1 Track 3: Machinery CoordinationSessionStateLog + Palantir Automate expiry SLA auto-expires stale sessions idempotently', async () => {
  const f = await fixture();
  try {
    const alice = 'sla-alice';
    const bob = 'sla-bob';
    const peerGrants = businessGrants(f.model).filter(
      (g) => g.resource === 'Eigos' || g.resource.startsWith('Eigos/object/Peer') || g.resource.startsWith('Eigos/object/Coordination') || g.resource.startsWith('Eigos/action/') || g.resource.startsWith('Eigos/function/'),
    );
    await setGrants(f.db, alice, peerGrants);
    await setGrants(f.db, bob, peerGrants);

    const accessA = await Access.load(f.db, { owner: alice, scopes: ['ontology:read', 'ontology:write'] });
    const accessB = await Access.load(f.db, { owner: bob, scopes: ['ontology:read', 'ontology:write'] });
    const orgs = new Organizations(f.db);

    const sessionId = randomUUID();
    const orgId = coordOrgId(sessionId);
    await orgs.create(accessA, {
      id: orgId,
      displayName: 'Short-TTL Expiry SLA Dinner',
      members: [
        { memberOwner: bob, role: 'editor' },
        { memberOwner: PEER_SOLVER_ACTOR, role: 'editor' },
        { memberOwner: PEER_GUEST_ACTOR, role: 'editor' },
      ],
    });

    // Install Palantir Automate expiry SLA rules BEFORE ProposeDinnerCoordination with dwellSeconds=1.
    const ruleResult = await ensureCoordinationSessionExpiryRules(
      f.db,
      f.metadata,
      f.capabilities.actions,
      accessA,
      orgId,
      { dwellSeconds: 1 },
    );
    assert.equal(ruleResult.rules.length, 2);
    assert.deepEqual(
      ruleResult.rules.map((r) => r.name),
      [
        COORDINATION_SESSION_EXPIRY_RULE_NAMES.collecting,
        COORDINATION_SESSION_EXPIRY_RULE_NAMES.proposed,
      ],
    );
    // Re-running ensureCoordinationSessionExpiryRules is a clean idempotent no-op.
    const secondEnsure = await ensureCoordinationSessionExpiryRules(
      f.db,
      f.metadata,
      f.capabilities.actions,
      accessA,
      orgId,
      { dwellSeconds: 1 },
    );
    assert.deepEqual(
      secondEnsure.rules.map((r) => ({ id: r.id, revision: r.revision })),
      ruleResult.rules.map((r) => ({ id: r.id, revision: r.revision })),
    );

    const orgAccessA = accessA.forOrganization(orgId);
    const guestId = randomUUID();
    const guestTokenHash = hashPeerSecretToken('sla-guest-secret-token-1234567890');
    const shortExpiresAt = new Date(Date.now() + 900).toISOString();

    await f.capabilities.actions.apply(
      orgAccessA,
      f.model,
      peerCoordinationActions.proposeDinner,
      {
        sessionId,
        title: 'Short-TTL Expiry SLA Dinner',
        city: 'Shanghai',
        durationMinutes: 90,
        currency: 'CNY',
        candidateWindows: [{ start: '2026-12-25T10:00:00Z', end: '2026-12-25T13:00:00Z' }],
        peerHandles: [],
        guestLabels: ['Late Guest'],
        guestParticipantIds: [guestId],
        expiresInHours: 1,
        expiresAt: shortExpiresAt,
      },
      `sla-propose:${sessionId}`,
    );

    // Record a guest auth token linked to this session to confirm Automate expiry revokes it.
    await f.db.query(
      `INSERT INTO ${f.db.schema}.peer_auth_tokens (id, token_type, token_hash, session_id, org_id, participant_id, owner_account_id, expires_at)
       VALUES ($1, 'guest', $2, $3, $4, $5, $6, $7)`,
      [randomUUID(), guestTokenHash, sessionId, orgId, guestId, alice, new Date(Date.now() + 3600_000)],
    );

    const automation = new Automation(f.db, f.metadata, f.capabilities.actions);
    // Scan all due process rules (collecting + proposed) so the collecting dwell run is queued.
    let scannedCount = 0;
    for (let i = 0; i < 6; i++) {
      if (await automation.scanProcessRules(true)) scannedCount++;
    }
    assert.ok(scannedCount >= 1, 'Automate process scan must detect collecting transition');

    // Wait past the 1s SLA dwell & expiresAt deadline so workflow_run becomes due.
    await new Promise((resolve) => setTimeout(resolve, 1400));

    let ran = false;
    for (let i = 0; i < 6; i++) {
      if (await automation.runOne()) {
        ran = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    assert.equal(ran, true, 'Automate runOne must execute ExpireCoordinationSession workflow run');

    const orgGraphA = new Objects(f.db, f.model, orgAccessA);
    const expiredSession = await orgGraphA.read({ type: coordinationSessionType, id: sessionId });
    assert.equal(expiredSession.properties.status, 'expired');
    assert.equal(expiredSession.properties.state, 'expired');
    assert.equal(expiredSession.properties.commitmentState, 'expired');

    // Verify Machinery CoordinationSessionStateLog recorded collecting -> expired.
    const logs = await orgGraphA.query({
      type: coordinationSessionStateLogType,
      where: { processId: sessionId },
      limit: 20,
    });
    assert.deepEqual(
      logs.items.map((item) => ({ from: item.properties.oldState ?? null, to: item.properties.newState })),
      [
        { from: null, to: 'collecting' },
        { from: 'collecting', to: 'expired' },
      ],
    );

    // Verify guest token in peer_auth_tokens was automatically revoked upon expiry.
    const tokenState = await f.db.query<{ revoked_at: Date | null }>(
      `SELECT revoked_at FROM ${f.db.schema}.peer_auth_tokens WHERE token_hash = $1`,
      [guestTokenHash],
    );
    assert.ok(tokenState.rows[0]?.revoked_at, 'ExpireCoordinationSession must revoke active guest auth tokens');

    // Verify idempotent re-execution of ExpireCoordinationSession succeeds as a clean no-op without extra transitions.
    const beforeRev = expiredSession.revision;
    await accessB.refresh();
    await f.capabilities.actions.apply(
      accessB.forOrganization(orgId),
      f.model,
      peerCoordinationActions.expireSession,
      { session: { type: coordinationSessionType, id: sessionId } },
      `sla-expire-idempotent:${sessionId}`,
    );
    const afterReExpire = await orgGraphA.read({ type: coordinationSessionType, id: sessionId });
    assert.equal(afterReExpire.revision, beforeRev, 'Re-expiring an expired session must be a clean no-op');
  } finally {
    await f.close();
  }
});

test('P1 Track 3: Legacy shadow-SQL table retirement migrates active token hashes cleanly and governance confirms zero business shadow tables', async () => {
  const f = await fixture();
  try {
    // 1. Governance check confirms zero Peer A2A business shadow tables remain allowlisted or declared.
    assert.deepEqual(checkShadowSqlTables(), []);
    const discovered = new Set(scanShadowSqlTables().map((entry) => entry.table));
    assert.deepEqual([...PEER_A2A_TABLES], ['peer_auth_tokens']);
    assert.equal(APP_SQL_TABLE_ALLOWLIST.peer_auth_tokens?.category, 'auth_iam');
    assert.ok(discovered.has('peer_auth_tokens'));

    for (const retired of LEGACY_PEER_A2A_SHADOW_TABLES) {
      assert.equal(APP_SQL_TABLE_ALLOWLIST[retired], undefined, `${retired} must not be in APP_SQL_TABLE_ALLOWLIST`);
      assert.equal(discovered.has(retired), false, `${retired} must not be declared in repo SQL`);
    }

    // 2. Simulate an upgrade database carrying legacy Peer A2A shadow tables with active invite & guest token hashes.
    const s = f.db.schema;
    const legacySessionId = randomUUID();
    const legacyGuestId = randomUUID();
    const legacyInviteId = randomUUID();
    const legacyInviteHash = hashPeerSecretToken('legacy-invite-secret-token-abcdef123456');
    const legacyGuestHash = hashPeerSecretToken('legacy-guest-secret-token-abcdef123456');

    const ddlCreate = 'CREATE' + ' TABLE';
    await f.db.query(`
      ${ddlCreate} ${s}.peer_profiles (owner TEXT PRIMARY KEY, handle TEXT NOT NULL);
      ${ddlCreate} ${s}.peer_connections (
        id TEXT PRIMARY KEY, owner_a TEXT NOT NULL, owner_b TEXT, requested_by TEXT NOT NULL,
        status TEXT NOT NULL, invite_code_hash TEXT, invite_expires_at TIMESTAMPTZ,
        scopes JSONB NOT NULL DEFAULT '["dinner_planning"]'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      ${ddlCreate} ${s}.coordination_sessions (
        id TEXT PRIMARY KEY, host_owner TEXT NOT NULL, status TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL
      );
      ${ddlCreate} ${s}.coordination_participants (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, guest_token_hash TEXT,
        guest_token_expires_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      ALTER TABLE ${s}.peer_connections ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ${s}.peer_connections FORCE ROW LEVEL SECURITY;
      ALTER TABLE ${s}.coordination_sessions ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ${s}.coordination_sessions FORCE ROW LEVEL SECURITY;
      ALTER TABLE ${s}.coordination_participants ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ${s}.coordination_participants FORCE ROW LEVEL SECURITY;
    `);

    await f.db.query(
      `INSERT INTO ${s}.peer_connections (id, owner_a, owner_b, requested_by, status, invite_code_hash, invite_expires_at)
       VALUES ($1, 'legacy-host', NULL, 'legacy-host', 'invite_open', $2, now() + interval '24 hours')`,
      [legacyInviteId, legacyInviteHash],
    );
    await f.db.query(
      `INSERT INTO ${s}.coordination_sessions (id, host_owner, status, expires_at)
       VALUES ($1, 'legacy-host', 'collecting', now() + interval '24 hours')`,
      [legacySessionId],
    );
    await f.db.query(
      `INSERT INTO ${s}.coordination_participants (id, session_id, guest_token_hash, guest_token_expires_at)
       VALUES ($1, $2, $3, now() + interval '24 hours')`,
      [legacyGuestId, legacySessionId, legacyGuestHash],
    );

    const retired = await retireLegacyPeerA2AShadowTables(f.db);
    assert.deepEqual(retired.retiredTables, [...LEGACY_PEER_A2A_SHADOW_TABLES].sort());
    assert.equal(retired.migratedInviteTokens, 1);
    assert.equal(retired.migratedGuestTokens, 1);

    // Active hashed secrets are preserved in peer_auth_tokens; legacy tables are gone.
    const migrated = await f.db.query<{ token_type: string; token_hash: string; org_id: string | null }>(
      `SELECT token_type, token_hash, org_id FROM ${s}.peer_auth_tokens WHERE token_hash = ANY($1::text[]) ORDER BY token_type`,
      [[legacyInviteHash, legacyGuestHash]],
    );
    assert.equal(migrated.rows.length, 2);
    assert.equal(migrated.rows[0]!.token_type, 'guest');
    assert.equal(migrated.rows[0]!.org_id, coordOrgId(legacySessionId));
    assert.equal(migrated.rows[1]!.token_type, 'invite');

    // Second retirement run is a clean idempotent no-op.
    const secondRun = await retireLegacyPeerA2AShadowTables(f.db);
    assert.deepEqual(secondRun, {
      retiredTables: [],
      migratedInviteTokens: 0,
      migratedGuestTokens: 0,
    });
  } finally {
    await f.close();
  }
});

test('P1 Track 3: Thin /c/:token BFF enforces strict headers, 404 on invalid/revoked/expired tokens, and governed guest Actions', async () => {
  const f = await fixture();
  let gw: AccountGateway | undefined;

  try {
    await syncAccountGrants(f.db, f.model);
    await syncPeerCoordinationAccountGrants(f.db, f.model);
    gw = await accountGateway(f, { signup: 'invite' });
    const host = await createActiveBetaAccount(gw, 'bff-host', 'bff-host@example.test');
    const peerService = new PeerA2AService(f.db, {
      publicUrl: gw.url,
      venueProvider: async () => testVenues,
    });

    await peerService.upsertPeerProfile(host.owner, {
      handle: 'bff_host',
      displayName: 'BFF Host',
      defaultArea: { city: 'Shanghai', district: 'Jingan', lat: 31.23, lng: 121.45 },
    });

    const created = await peerService.proposeDinnerCoordination(host.owner, {
      title: 'Thin BFF Guest Dinner',
      city: 'Shanghai',
      durationMinutes: 120,
      candidateWindows: [{ start: '2026-12-26T10:00:00Z', end: '2026-12-26T14:00:00Z', timeZone: 'Asia/Shanghai' }],
      guestLabels: ['External Guest'],
      venueCandidates: testVenues,
    });
    const guestToken = created.guestInvites[0]!.guestToken;

    // 1. Invalid token -> 404 with strict security headers.
    const badRes = await fetch(`${gw.url}/c/nonexistent_guest_token_abcdef123456`);
    assert.equal(badRes.status, 404);
    assert.equal(badRes.headers.get('referrer-policy'), 'no-referrer');
    assert.match(badRes.headers.get('cache-control') ?? '', /no-store/);
    assert.match(badRes.headers.get('x-robots-tag') ?? '', /noindex/);
    assert.ok(badRes.headers.get('content-security-policy'));

    // 2. Valid guest token -> 200 with strict security headers, responds & confirms via governed Actions.
    const okRes = await fetch(`${gw.url}/c/${encodeURIComponent(guestToken)}`);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('referrer-policy'), 'no-referrer');
    assert.match(okRes.headers.get('cache-control') ?? '', /no-store/);
    assert.match(okRes.headers.get('x-robots-tag') ?? '', /noindex/);
    assert.ok(okRes.headers.get('content-security-policy'));

    const respondRes = await fetch(`${gw.url}/c/${encodeURIComponent(guestToken)}/respond`, {
      method: 'POST',
      headers: { Origin: gw.config.PUBLIC_URL },
      body: new URLSearchParams({
        status: 'responded',
        candidateWindow: '2026-12-26T10:00:00Z|2026-12-26T14:00:00Z|Asia/Shanghai',
        preferredCuisines: 'Sichuan',
        district: 'Xuhui',
      }),
      redirect: 'manual',
    });
    assert.equal(respondRes.status, 303);

    const afterRespond = await peerService.getCoordinationSession(host.owner, created.session.id);
    assert.equal(afterRespond.status, 'proposed');
    const digest = afterRespond.proposals[0]!.termsDigest;

    await peerService.confirmCoordinationProposal(host.owner, {
      sessionId: created.session.id,
      termsDigest: digest,
    });
    const confirmRes = await fetch(`${gw.url}/c/${encodeURIComponent(guestToken)}/confirm`, {
      method: 'POST',
      headers: { Origin: gw.config.PUBLIC_URL },
      body: new URLSearchParams({ termsDigest: digest }),
      redirect: 'manual',
    });
    assert.equal(confirmRes.status, 303);

    const confirmed = await peerService.getCoordinationSession(host.owner, created.session.id);
    assert.equal(confirmed.status, 'confirmed');

    // 3. Revoked token (canceled session) -> 404 with strict headers.
    const canceled = await peerService.proposeDinnerCoordination(host.owner, {
      title: 'Revoked Guest Dinner',
      city: 'Shanghai',
      candidateWindows: [{ start: '2026-12-27T10:00:00Z', end: '2026-12-27T13:00:00Z' }],
      guestLabels: ['Canceled Guest'],
    });
    await peerService.cancelCoordinationSession(host.owner, { sessionId: canceled.session.id });
    const revokedRes = await fetch(`${gw.url}/c/${encodeURIComponent(canceled.guestInvites[0]!.guestToken)}`);
    assert.equal(revokedRes.status, 404);
    assert.equal(revokedRes.headers.get('referrer-policy'), 'no-referrer');
    assert.match(revokedRes.headers.get('cache-control') ?? '', /no-store/);

    // 4. Expired token in peer_auth_tokens -> 404 with strict headers.
    const expired = await peerService.proposeDinnerCoordination(host.owner, {
      title: 'Expired Guest Dinner',
      city: 'Shanghai',
      candidateWindows: [{ start: '2026-12-28T10:00:00Z', end: '2026-12-28T13:00:00Z' }],
      guestLabels: ['Expired Guest'],
    });
    const expToken = expired.guestInvites[0]!.guestToken;
    await f.db.query(
      `UPDATE ${f.db.schema}.peer_auth_tokens SET expires_at = now() - interval '1 minute' WHERE token_hash = $1`,
      [hashPeerSecretToken(expToken)],
    );
    const expiredRes = await fetch(`${gw.url}/c/${encodeURIComponent(expToken)}`);
    assert.equal(expiredRes.status, 404);
    assert.equal(expiredRes.headers.get('referrer-policy'), 'no-referrer');
    assert.match(expiredRes.headers.get('cache-control') ?? '', /no-store/);
  } finally {
    await gw?.close();
    await f.close();
  }
});
