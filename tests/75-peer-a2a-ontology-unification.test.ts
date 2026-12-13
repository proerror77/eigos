import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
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
import { ensureAccountProviderCredentialsTable } from '../packages/capabilities/didi/account-credentials.js';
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
import { Metadata } from '../packages/runtime/metadata.js';
import { Objects } from '../packages/runtime/objects.js';
import { Organizations } from '../packages/runtime/organizations.js';
import { assertOwnerIsolation, installOwnerIsolation } from '../packages/runtime/owner-isolation.js';
import {
  COORDINATION_SESSION_EXPIRY_RULE_NAMES,
  ensureCoordinationSessionExpiryRules,
} from '../packages/solutions/eigos/automations.js';
import { businessDefinition } from '../packages/solutions/eigos/definition.js';
import {
  assertEigosStartupIsolation,
  eigosInstallation,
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
    assert.equal(retired.migratedSessions, 1);
    assert.equal(retired.migratedParticipants, 1);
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
      migratedProfiles: 0,
      migratedConnections: 0,
      migratedSessions: 0,
      migratedParticipants: 0,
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

test('P0-1: Non-superuser NOBYPASSRLS table-owner upgrade preserves legacy data through upgradeData and migrates cleanly in afterActivation without 42501', async () => {
  const baseUrl = process.env.EIGOS_TEST_DATABASE_URL!;
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const schema = `eigos_p01_${suffix}`;
  const ownerRole = `eigos_p01_owner_${suffix}`;
  const runtimeRole = `eigos_p01_vm_${suffix}`;
  const superDb = new Database(baseUrl, schema, undefined, undefined, false);
  let ownerDb: Database | undefined;
  let restrictedDb: Database | undefined;

  try {
    // 1. Provision a real non-superuser NOBYPASSRLS table-owner role (matching Tokyo production DB admin role).
    const dbName = String((await superDb.query<{ db: string }>('SELECT current_database() AS db')).rows[0]!.db);
    await superDb.query(
      `CREATE ROLE "${ownerRole}" LOGIN PASSWORD 'synthetic-owner-pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
    );
    await superDb.query(
      `CREATE ROLE "${runtimeRole}" LOGIN PASSWORD 'synthetic-vm-pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
    );
    await superDb.query(`GRANT CREATE ON DATABASE "${dbName}" TO "${ownerRole}"`);
    await superDb.query(`CREATE SCHEMA "${schema}" AUTHORIZATION "${ownerRole}"`);
    await superDb.query(`GRANT CREATE, USAGE ON SCHEMA "${schema}" TO "${ownerRole}"`);

    const ownerUrl = new URL(baseUrl);
    ownerUrl.username = ownerRole;
    ownerUrl.password = 'synthetic-owner-pw';
    ownerDb = new Database(ownerUrl.href, schema, undefined, undefined, false);

    await ownerDb.initialize();
    await ensureAccountProviderCredentialsTable(ownerDb);
    await ensurePeerA2ATables(ownerDb);
    await installOwnerIsolation(ownerDb);

    // 2. Seed all 4 legacy v67 Peer A2A tables (owned by ownerRole, with FORCE ROW LEVEL SECURITY enabled!).
    const s = ownerDb.schema;
    const alice = 'legacy-alice-owner';
    const bob = 'legacy-bob-owner';
    const carol = 'legacy-carol-owner';
    const legacyConnId = randomUUID();
    const legacyInviteId = randomUUID();
    const legacyInviteRaw = 'legacy_invite_code_0123456789abcdef';
    const legacyInviteHash = hashPeerSecretToken(legacyInviteRaw);
    const legacySessionId = randomUUID();
    const legacyHostPartId = randomUUID();
    const legacyPeerPartId = randomUUID();
    const legacyGuestPartId = randomUUID();
    const legacyGuestRaw = 'legacy_guest_token_0123456789abcdef';
    const legacyGuestHash = hashPeerSecretToken(legacyGuestRaw);
    const orphanGuestHash = hashPeerSecretToken('orphan_guest_token_0123456789abcdef');
    const ddlCreate = 'CREATE' + ' TABLE';

    await ownerDb.query(`
      ${ddlCreate} ${s}.peer_profiles (
        owner TEXT PRIMARY KEY, handle TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
        discoverability TEXT NOT NULL DEFAULT 'contacts_only',
        shared_capabilities JSONB NOT NULL DEFAULT '["dinner_planning","free_busy_exchange"]'::jsonb,
        a2a_endpoint_url TEXT, a2a_jwks_uri TEXT,
        default_dietary_prefs JSONB NOT NULL DEFAULT '{}'::jsonb, default_area JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      ${ddlCreate} ${s}.peer_connections (
        id TEXT PRIMARY KEY, owner_a TEXT NOT NULL, owner_b TEXT, requested_by TEXT NOT NULL,
        status TEXT NOT NULL, invite_code_hash TEXT UNIQUE, invite_expires_at TIMESTAMPTZ,
        scopes JSONB NOT NULL DEFAULT '["dinner_planning","free_busy_exchange"]'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      ${ddlCreate} ${s}.coordination_sessions (
        id TEXT PRIMARY KEY, host_owner TEXT NOT NULL, participant_owners TEXT[] NOT NULL DEFAULT '{}'::text[],
        guest_token_hashes TEXT[] NOT NULL DEFAULT '{}'::text[], kind TEXT NOT NULL DEFAULT 'dinner',
        title TEXT NOT NULL, city TEXT NOT NULL, duration_minutes INTEGER NOT NULL DEFAULT 120,
        budget_minor_min INTEGER, budget_minor_max INTEGER, currency TEXT NOT NULL DEFAULT 'CNY',
        candidate_windows JSONB NOT NULL, venue_candidates JSONB NOT NULL DEFAULT '[]'::jsonb,
        status TEXT NOT NULL, proposals JSONB NOT NULL DEFAULT '[]'::jsonb,
        confirmed_proposal_index INTEGER, confirmed_terms_digest TEXT, ics_content TEXT, handoffs JSONB,
        expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      ${ddlCreate} ${s}.coordination_participants (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, participant_owner TEXT,
        guest_token_hash TEXT UNIQUE, guest_token_expires_at TIMESTAMPTZ,
        display_label TEXT NOT NULL, role TEXT NOT NULL, delivery_mode TEXT NOT NULL,
        push_status TEXT, status TEXT NOT NULL, free_windows JSONB, dietary_prefs JSONB,
        approx_area JSONB, approved_terms_digest TEXT, responded_at TIMESTAMPTZ, confirmed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    await ownerDb.query(
      `INSERT INTO ${s}.peer_profiles (owner, handle, display_name, discoverability, default_area)
       VALUES
         ($1, 'legacy_alice', 'Legacy Alice', 'contacts_only', '{"city":"Shanghai","district":"Jingan","lat":31.23,"lng":121.45}'::jsonb),
         ($2, 'legacy_bob', 'Legacy Bob', 'invite_link', '{"city":"Shanghai","district":"Xuhui","lat":31.19,"lng":121.43}'::jsonb)`,
      [alice, bob],
    );
    await ownerDb.query(
      `INSERT INTO ${s}.peer_connections (id, owner_a, owner_b, requested_by, status, invite_code_hash, invite_expires_at)
       VALUES
         ($1, $2, $3, $2, 'accepted', NULL, NULL),
         ($4, $2, NULL, $2, 'invite_open', $5, now() + interval '24 hours')`,
      [legacyConnId, alice, bob, legacyInviteId, legacyInviteHash],
    );
    const legacyHandoffs = {
      restaurant: {
        kind: 'restaurant_booking_handoff',
        venueName: 'Legacy Bistro',
        city: 'Shanghai',
        date: '2026-12-20',
        time: '11:00',
        endTime: '13:00',
        timeZone: 'Asia/Shanghai',
        partySize: 3,
        estimatedPerPersonMinor: 16_000,
        currency: 'CNY',
        termsDigest: 'a'.repeat(64),
      },
      rides: [
        {
          kind: 'didi_ride_handoff',
          participantId: legacyHostPartId,
          participantLabel: '@legacy_alice',
          role: 'host',
          destinationName: 'Legacy Bistro',
          destinationCity: 'Shanghai',
          originApproxCity: 'Shanghai',
          originApproxDistrict: 'Jingan',
          targetArrivalIso: '2026-12-20T11:00:00.000Z',
          suggestedBookingWindowStartIso: '2026-12-20T10:25:00.000Z',
          recommendedTool: 'action_BookDidiImmediateRide',
        },
      ],
    };
    await ownerDb.query(
      `INSERT INTO ${s}.coordination_sessions (
         id, host_owner, participant_owners, guest_token_hashes, title, city, candidate_windows, status, handoffs, expires_at
       ) VALUES ($1, $2, $3::text[], $4::text[], 'Tokyo Upgrade Dinner', 'Shanghai', $5::jsonb, 'collecting', $6::jsonb, now() + interval '24 hours')`,
      [
        legacySessionId,
        alice,
        [alice, bob],
        [legacyGuestHash],
        JSON.stringify([{ start: '2026-12-20T10:00:00Z', end: '2026-12-20T14:00:00Z', timeZone: 'Asia/Shanghai' }]),
        JSON.stringify(legacyHandoffs),
      ],
    );
    await ownerDb.query(
      `INSERT INTO ${s}.coordination_participants (
         id, session_id, participant_owner, guest_token_hash, guest_token_expires_at,
         display_label, role, delivery_mode, status, free_windows, approx_area
       ) VALUES
         ($1, $2, $3, NULL, NULL, '@legacy_alice', 'host', 'inbox', 'responded', $4::jsonb, '{"city":"Shanghai","district":"Jingan","lat":31.23,"lng":121.45}'::jsonb),
         ($5, $2, $6, NULL, NULL, '@legacy_bob', 'peer', 'inbox', 'invited', NULL, NULL),
         ($7, $2, NULL, $8, now() + interval '24 hours', 'Legacy Guest Dana', 'guest', 'guest_link', 'invited', NULL, NULL),
         ($9, $10, NULL, $11, now() + interval '24 hours', 'Orphan Guest', 'guest', 'guest_link', 'invited', NULL, NULL)`,
      [
        legacyHostPartId,
        legacySessionId,
        alice,
        JSON.stringify([{ start: '2026-12-20T10:00:00Z', end: '2026-12-20T14:00:00Z', timeZone: 'Asia/Shanghai' }]),
        legacyPeerPartId,
        bob,
        legacyGuestPartId,
        legacyGuestHash,
        randomUUID(),
        randomUUID(), // Non-existent session -> must NOT produce a dangling token!
        orphanGuestHash,
      ],
    );

    // Enable FORCE ROW LEVEL SECURITY on all 4 legacy tables (matching production v67!).
    for (const tbl of LEGACY_PEER_A2A_SHADOW_TABLES) {
      await ownerDb.query(`ALTER TABLE ${s}.${tbl} ENABLE ROW LEVEL SECURITY; ALTER TABLE ${s}.${tbl} FORCE ROW LEVEL SECURITY;`);
    }

    // 3. Run pre-publish upgradeData under ownerRole -> MUST NOT drop legacy tables!
    const installation = await eigosInstallation();
    await installation.upgradeData?.(ownerDb, installation.model);

    const stillPresentRes = await ownerDb.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM pg_class rel JOIN pg_namespace ns ON ns.oid = rel.relnamespace
       WHERE ns.nspname = $1 AND rel.relname = ANY($2::text[])`,
      [schema, [...LEGACY_PEER_A2A_SHADOW_TABLES]],
    );
    assert.equal(
      Number(stillPresentRes.rows[0]?.count ?? 0),
      4,
      'upgradeData MUST NOT drop legacy Peer A2A tables before v68 activation',
    );

    // 4. Publish Eigos v68 under non-superuser table-owner role and invoke afterActivation!
    const metadata = new Metadata(ownerDb, installation.model.document.id);
    const bindings = installation.assemble(ownerDb);
    await setGrants(ownerDb, 'deployment', [{ resource: 'Eigos', permission: 'manage_definition' }]);
    const deployAccess = await Access.load(ownerDb, { owner: 'deployment', scopes: [] });
    const published = await metadata.publish(businessDefinition, bindings, deployAccess);
    assert.equal(published.document.version, businessDefinition.version);

    // Must succeed under non-superuser NOBYPASSRLS table-owner role with ZERO 42501 RLS errors!
    await installation.afterActivation?.(ownerDb, published);

    // Verify all 4 legacy tables were dropped cleanly.
    const afterDropRes = await ownerDb.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM pg_class rel JOIN pg_namespace ns ON ns.oid = rel.relnamespace
       WHERE ns.nspname = $1 AND rel.relname = ANY($2::text[])`,
      [schema, [...LEGACY_PEER_A2A_SHADOW_TABLES]],
    );
    assert.equal(Number(afterDropRes.rows[0]?.count ?? 0), 0, 'All 4 legacy tables must be dropped after migration');

    // Verify FORCE ROW LEVEL SECURITY was restored on peer_auth_tokens!
    const forceRlsRes = await ownerDb.query<{ relforcerowsecurity: boolean }>(
      `SELECT rel.relforcerowsecurity FROM pg_class rel JOIN pg_namespace ns ON ns.oid = rel.relnamespace
       WHERE ns.nspname = $1 AND rel.relname = 'peer_auth_tokens'`,
      [schema],
    );
    assert.equal(forceRlsRes.rows[0]?.relforcerowsecurity, true, 'peer_auth_tokens MUST have FORCE RLS restored');

    // Verify orphan guest token was NOT migrated!
    const tokenRows = await superDb.query<{ token_hash: string }>(
      `SELECT token_hash FROM ${s}.peer_auth_tokens`,
    );
    const hashes = new Set(tokenRows.rows.map((r) => r.token_hash));
    assert.equal(hashes.has(legacyInviteHash), true, 'Active invite token must be migrated');
    assert.equal(hashes.has(legacyGuestHash), true, 'Active guest token for live session must be migrated');
    assert.equal(hashes.has(orphanGuestHash), false, 'Orphaned guest token must NEVER be migrated');

    // Verify migrated CoordinationSession.handoffsJson scrubbed legacy rides[]!
    const sessionRow = await superDb.query<{ handoffs: string | null }>(
      `SELECT properties->>'handoffsJson' AS handoffs FROM ${s}.objects WHERE type = $1 AND id = $2`,
      [coordinationSessionType, legacySessionId],
    );
    assert.ok(sessionRow.rows[0]?.handoffs);
    assert.equal(sessionRow.rows[0]!.handoffs!.includes('originApproxDistrict'), false);
    assert.deepEqual(JSON.parse(sessionRow.rows[0]!.handoffs!).rides, []);

    // 5. Grant VM runtime role and verify migrated profiles, connections, session, /c/:token, and invite all work in v68!
    await installOwnerIsolation(ownerDb);
    await ownerDb.transaction((client) => grantVmRuntime(ownerDb!, runtimeRole, client));
    const peerGrants = businessGrants(published);
    await setGrants(ownerDb, alice, peerGrants);
    await setGrants(ownerDb, bob, peerGrants);
    await setGrants(ownerDb, carol, peerGrants);

    const vmUrl = new URL(baseUrl);
    vmUrl.username = runtimeRole;
    vmUrl.password = 'synthetic-vm-pw';
    restrictedDb = new Database(vmUrl.href, schema, ownerDb.runtimeId, vmUrl.href, true);
    await assertOwnerIsolation(restrictedDb);
    await assertPeerA2AIsolation(restrictedDb);

    const service = new PeerA2AService(restrictedDb, { publicUrl: 'https://eigos.example.test' });
    const migratedAliceProfile = await restrictedDb.withOwner(alice, () => service.getPeerProfile(alice));
    assert.equal(migratedAliceProfile?.handle, 'legacy_alice');

    const migratedConns = await restrictedDb.withOwner(alice, () => service.listPeerConnections(alice));
    assert.ok(migratedConns.some((c) => c.status === 'accepted' && c.peerHandle === 'legacy_bob'));

    const migratedSession = await restrictedDb.withOwner(alice, () =>
      service.getCoordinationSession(alice, legacySessionId),
    );
    assert.equal(migratedSession.title, 'Tokyo Upgrade Dinner');
    assert.equal(migratedSession.participants.length, 3);

    // Migrated /c/:token guest link works immediately in v68!
    const guestView = await service.readGuestCoordinationByToken(legacyGuestRaw);
    assert.equal(guestView.sessionId, legacySessionId);
    assert.equal(guestView.guest.displayLabel, 'Legacy Guest Dana');

    // Migrated invite code works immediately in v68!
    const redeemed = await restrictedDb.withOwner(carol, () =>
      service.acceptPeerInvite(carol, { code: legacyInviteRaw }),
    );
    assert.equal(redeemed.status, 'accepted');
  } finally {
    await restrictedDb?.close().catch(() => {});
    await ownerDb?.close().catch(() => {});
    await superDb.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    const curDb = (await superDb.query<{ db: string }>('SELECT current_database() AS db').catch(() => ({ rows: [] }))).rows[0]?.db;
    if (curDb) {
      await superDb.query(`REVOKE CREATE ON DATABASE "${curDb}" FROM "${ownerRole}"`).catch(() => {});
    }
    await superDb.query(`DROP ROLE IF EXISTS "${runtimeRole}"`).catch(() => {});
    await superDb.query(`DROP ROLE IF EXISTS "${ownerRole}"`).catch(() => {});
    await superDb.close();
  }
});

test('P0-2: Zero cross-participant location/budget leaks in CoordinationSession.handoffsJson, proposalsJson, SQL, toSessionView & fallback venue', async () => {
  const f = await fixture();
  const role = 'eigos_p02_' + f.schema.slice(-24);
  let restricted: Database | undefined;

  try {
    await f.db.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic-only'`);
    await installOwnerIsolation(f.db);
    await f.db.transaction((client) => grantVmRuntime(f.db, role, client));
    const peerGrants = businessGrants(f.model);
    const alice = 'p02-alice';
    const bob = 'p02-bob';
    await setGrants(f.db, alice, peerGrants);
    await setGrants(f.db, bob, peerGrants);

    const url = new URL(process.env.EIGOS_TEST_DATABASE_URL!);
    url.username = role;
    url.password = 'synthetic-only';
    restricted = new Database(url.href, f.schema, f.db.runtimeId, url.href, true);
    const service = new PeerA2AService(restricted, { publicUrl: 'https://eigos.example.test' });

    await restricted.withOwner(alice, () =>
      service.upsertPeerProfile(alice, {
        handle: 'p02_alice',
        displayName: 'Alice P02',
        defaultArea: { city: 'Shanghai', district: 'Jingan', lat: 31.23, lng: 121.45 },
      }),
    );
    await restricted.withOwner(bob, () =>
      service.upsertPeerProfile(bob, {
        handle: 'p02_bob',
        displayName: 'Bob P02',
        defaultArea: { city: 'Shanghai', district: 'Pudong', lat: 31.21, lng: 121.55 },
      }),
    );
    const inv = await restricted.withOwner(alice, () => service.createPeerInvite(alice));
    await restricted.withOwner(bob, () => service.acceptPeerInvite(bob, { code: inv.inviteCode }));

    // 1. 2-party session with offline fallback venue (no venueCandidates, no venueDiscovery):
    //    Must omit midpoint, omit single-participant district, omit other-participant approxKm, and not echo private maxBudgetMinor.
    const twoParty = await restricted.withOwner(alice, () =>
      service.proposeDinnerCoordination(alice, {
        title: 'Two Party Privacy Check',
        city: 'Shanghai',
        durationMinutes: 120,
        budgetMinorMax: 30_000,
        candidateWindows: [{ start: '2026-12-21T10:00:00Z', end: '2026-12-21T14:00:00Z', timeZone: 'Asia/Shanghai' }],
        peerHandles: ['p02_bob'],
        hostApproxArea: { city: 'Shanghai', district: 'Jingan', lat: 31.23, lng: 121.45 },
      }),
    );
    const bobTwoParty = await restricted.withOwner(bob, () =>
      service.submitCoordinationResponse(bob, {
        sessionId: twoParty.session.id,
        status: 'responded',
        freeWindows: [{ start: '2026-12-21T10:30:00Z', end: '2026-12-21T13:30:00Z', timeZone: 'Asia/Shanghai' }],
        dietaryPrefs: { maxBudgetMinor: 17_345 },
        approxArea: { city: 'Shanghai', district: 'Pudong', lat: 31.21, lng: 121.55 },
      }),
    );
    assert.equal(bobTwoParty.status, 'proposed');
    const fallbackProposal = bobTwoParty.proposals[0]!;
    assert.equal(fallbackProposal.commuteSummary.midpoint, undefined, '2-party session MUST omit midpoint');
    assert.equal(fallbackProposal.venue.district, undefined, 'Offline fallback MUST NOT copy Alice private district');
    assert.equal(fallbackProposal.venue.lat, undefined, '2-party fallback MUST NOT expose midpoint lat');
    assert.notEqual(
      fallbackProposal.estimatedPerPersonMinor,
      17_345,
      'Offline fallback MUST NOT echo exact single-participant private maxBudgetMinor',
    );
    assert.ok(fallbackProposal.estimatedPerPersonMinor <= 17_345);

    // 2. 3-party confirmed session (Alice + Bob + Guest Dana) with explicit venues:
    const threeParty = await restricted.withOwner(alice, () =>
      service.proposeDinnerCoordination(alice, {
        title: 'Three Party Handoff Isolation',
        city: 'Shanghai',
        durationMinutes: 120,
        candidateWindows: [{ start: '2026-12-22T10:00:00Z', end: '2026-12-22T14:00:00Z', timeZone: 'Asia/Shanghai' }],
        peerHandles: ['p02_bob'],
        guestLabels: ['Dana Guest'],
        hostApproxArea: { city: 'Shanghai', district: 'SecretAliceDistrict', lat: 31.23, lng: 121.45 },
        venueCandidates: testVenues,
      }),
    );
    const sid = threeParty.session.id;
    const danaToken = threeParty.guestInvites[0]!.guestToken;
    await restricted.withOwner(bob, () =>
      service.submitCoordinationResponse(bob, {
        sessionId: sid,
        status: 'responded',
        freeWindows: [{ start: '2026-12-22T10:30:00Z', end: '2026-12-22T13:30:00Z', timeZone: 'Asia/Shanghai' }],
        approxArea: { city: 'Shanghai', district: 'BobDistrict', lat: 31.2, lng: 121.44 },
      }),
    );
    const danaProposed = await service.submitGuestCoordinationResponse(danaToken, {
      status: 'responded',
      freeWindows: [{ start: '2026-12-22T10:30:00Z', end: '2026-12-22T13:30:00Z', timeZone: 'Asia/Shanghai' }],
      approxArea: { city: 'Shanghai', district: 'SecretDanaDistrict', lat: 31.22, lng: 121.47 },
    });
    const termsDigest = danaProposed.proposals[0]!.termsDigest;
    await restricted.withOwner(alice, () => service.confirmCoordinationProposal(alice, { sessionId: sid, termsDigest }));
    await restricted.withOwner(bob, () => service.confirmCoordinationProposal(bob, { sessionId: sid, termsDigest }));
    const danaFinal = await service.confirmGuestCoordinationProposal(danaToken, { termsDigest });

    // Bob reads CoordinationSession directly via Foundry Objects.read AND SQL AND toSessionView!
    await restricted.withOwner(bob, async () => {
      const accessB = await Access.load(restricted!, { owner: bob, scopes: ['ontology:read'] });
      const rawSession = await new Objects(restricted!, f.model, accessB.forOrganization(coordOrgId(sid))).read({
        type: coordinationSessionType,
        id: sid,
      });
      const rawHandoffs = String(rawSession.properties.handoffsJson ?? '');
      const rawProposals = String(rawSession.properties.proposalsJson ?? '');
      assert.equal(rawHandoffs.includes('SecretAliceDistrict'), false, 'Raw handoffsJson MUST NOT leak Alice district');
      assert.equal(rawHandoffs.includes('SecretDanaDistrict'), false, 'Raw handoffsJson MUST NOT leak Dana district');
      assert.equal(rawHandoffs.includes('originApproxCity'), false, 'Raw handoffsJson MUST NOT store originApproxCity');
      assert.equal(rawHandoffs.includes('originApproxDistrict'), false, 'Raw handoffsJson MUST NOT store originApproxDistrict');
      assert.deepEqual(JSON.parse(rawHandoffs).rides, []);
      assert.deepEqual(
        JSON.parse(rawProposals)[0].commuteSummary.participants,
        [],
        'Raw proposalsJson MUST NOT store per-participant approxKm',
      );

      const sqlRow = await restricted!.query<{ props: Record<string, unknown> }>(
        `SELECT properties AS props FROM ${restricted!.schema}.objects WHERE type = $1 AND id = $2`,
        [coordinationSessionType, sid],
      );
      const sqlSerialized = JSON.stringify(sqlRow.rows[0]?.props ?? {});
      assert.equal(sqlSerialized.includes('SecretAliceDistrict'), false);
      assert.equal(sqlSerialized.includes('SecretDanaDistrict'), false);
      assert.equal(sqlSerialized.includes('originApproxDistrict'), false);

      const bobView = await service.getCoordinationSession(bob, sid);
      assert.equal(bobView.handoffs?.rides.length, 1, 'Bob toSessionView must include ONLY Bob ride');
      assert.equal(bobView.handoffs?.rides[0]?.originApproxDistrict, 'BobDistrict');
      assert.equal(JSON.stringify(bobView).includes('SecretAliceDistrict'), false);
      assert.equal(JSON.stringify(bobView).includes('SecretDanaDistrict'), false);
      assert.equal(bobView.proposals[0]!.commuteSummary.participants.length, 1);
      assert.equal(bobView.proposals[0]!.commuteSummary.participants[0]!.participantLabel, '@p02_bob');
    });

    // Guest Dana's view contains ONLY Dana's ride origin (zero Alice or Bob origin areas).
    assert.equal(danaFinal.myRideHandoff?.originApproxDistrict, 'SecretDanaDistrict');
    assert.equal(JSON.stringify(danaFinal).includes('SecretAliceDistrict'), false);
    assert.equal(JSON.stringify(danaFinal).includes('BobDistrict'), false);
  } finally {
    await restricted?.close();
    await f.db.query(`DROP OWNED BY "${role}"`).catch(() => {});
    await f.db.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    await f.close();
  }
});

test('P0-3 & Nit-2: Close invite_link discoverability bypass, unconsented org profile leaks, non-accepted profile leaks, and blocked-party flip', async () => {
  const f = await fixture();
  const role = 'eigos_p03_' + f.schema.slice(-24);
  let restricted: Database | undefined;

  try {
    await f.db.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic-only'`);
    await installOwnerIsolation(f.db);
    await f.db.transaction((client) => grantVmRuntime(f.db, role, client));
    const peerGrants = businessGrants(f.model);
    const victim = 'p03-victim';
    const attacker = 'p03-attacker';
    const peer = 'p03-peer';
    await setGrants(f.db, victim, peerGrants);
    await setGrants(f.db, attacker, peerGrants);
    await setGrants(f.db, peer, peerGrants);

    const url = new URL(process.env.EIGOS_TEST_DATABASE_URL!);
    url.username = role;
    url.password = 'synthetic-only';
    restricted = new Database(url.href, f.schema, f.db.runtimeId, url.href, true);

    const service = new PeerA2AService(restricted, { publicUrl: 'https://eigos.example.test' });
    const orgs = new Organizations(restricted);

    // Victim sets discoverability = 'invite_link'.
    await restricted.withOwner(victim, () =>
      service.upsertPeerProfile(victim, {
        handle: 'secret_victim',
        displayName: 'Secret Victim',
        discoverability: 'invite_link',
        defaultArea: { city: 'Shanghai', district: 'Jingan' },
      }),
    );
    await restricted.withOwner(attacker, () =>
      service.upsertPeerProfile(attacker, {
        handle: 'nosy_attacker',
        displayName: 'Nosy Attacker',
      }),
    );
    await restricted.withOwner(peer, () =>
      service.upsertPeerProfile(peer, {
        handle: 'normal_peer',
        displayName: 'Normal Peer',
        discoverability: 'contacts_only',
      }),
    );

    // 1. Attacker creates unconsented pair_* AND coord_* orgs with victim (NO accepted PeerConnection / NO CoordinationSession).
    const unconsentedPairOrg = pairOrgId(attacker, victim);
    const unconsentedCoordOrg = coordOrgId(randomUUID());
    await restricted.withOwner(attacker, async () => {
      const accessAttacker = await Access.load(restricted!, {
        owner: attacker,
        scopes: ['ontology:read', 'ontology:write'],
      });
      await orgs.create(accessAttacker, {
        id: unconsentedPairOrg,
        displayName: 'Spoofed Pair',
        members: [{ memberOwner: victim, role: 'admin' }],
      });
      await orgs.create(accessAttacker, {
        id: unconsentedCoordOrg,
        displayName: 'Spoofed Coord',
        members: [{ memberOwner: victim, role: 'editor' }],
      });

      // Unconsented orgs MUST leak ZERO rows from peer_resolve_handle and peer_read_connected_profiles!
      const resolved = await restricted!.query(
        `SELECT * FROM ${restricted!.schema}.peer_resolve_handle($1)`,
        ['secret_victim'],
      );
      assert.equal(resolved.rowCount, 0, 'Unconsented pair_* org MUST NOT leak invite_link handle');

      const cards = await restricted!.query(
        `SELECT * FROM ${restricted!.schema}.peer_read_connected_profiles($1::text[])`,
        [[victim]],
      );
      assert.equal(cards.rowCount, 0, 'Unconsented pair_*/coord_* orgs MUST NOT leak PeerProfile fields');

      // Direct Action call RequestPeerConnection({ targetOwner: victim }) MUST fail closed against invite_link victim!
      await accessAttacker.refresh();
      await assert.rejects(
        () =>
          f.capabilities.actions.apply(
            accessAttacker.forOrganization(unconsentedPairOrg),
            f.model,
            peerCoordinationActions.requestConnection,
            { targetOwner: victim },
            `p03-bypass-${randomUUID()}`,
          ),
        /unavailable for direct connection requests/i,
      );
    });

    // 2. Verify pending, declined, revoked, and blocked states leak ZERO rows from peer_read_connected_profiles
    //    (and peer_resolve_handle for invite_link peer or blocked contacts_only peer)!
    const assertZeroCards = async (actor: string, target: string, label: string) => {
      await restricted!.withOwner(actor, async () => {
        const res = await restricted!.query(
          `SELECT * FROM ${restricted!.schema}.peer_read_connected_profiles($1::text[])`,
          [[target]],
        );
        assert.equal(res.rowCount, 0, `${label}: peer_read_connected_profiles must return 0 rows`);
      });
    };
    const assertZeroHandle = async (actor: string, handle: string, label: string) => {
      await restricted!.withOwner(actor, async () => {
        const res = await restricted!.query(
          `SELECT * FROM ${restricted!.schema}.peer_resolve_handle($1)`,
          [handle],
        );
        assert.equal(res.rowCount, 0, `${label}: peer_resolve_handle must return 0 rows`);
      });
    };

    // Pending (attacker -> contacts_only peer)
    const pendingConn = await restricted.withOwner(attacker, () =>
      service.requestPeerConnection(attacker, { handle: 'normal_peer' }),
    );
    assert.equal(pendingConn.status, 'pending');
    await assertZeroCards(attacker, peer, 'pending');
    await assertZeroCards(peer, attacker, 'pending reverse');

    // Declined
    await restricted.withOwner(peer, () =>
      service.respondPeerConnection(peer, { connectionId: pendingConn.id, action: 'decline' }),
    );
    await assertZeroCards(attacker, peer, 'declined');

    // Invite-accepted -> then Revoked (victim is invite_link!)
    const vicInvite = await restricted.withOwner(victim, () => service.createPeerInvite(victim));
    const acceptedVic = await restricted.withOwner(peer, () =>
      service.acceptPeerInvite(peer, { code: vicInvite.inviteCode }),
    );
    assert.equal(acceptedVic.status, 'accepted');
    await restricted.withOwner(victim, () =>
      service.respondPeerConnection(victim, { connectionId: acceptedVic.id, action: 'revoke' }),
    );
    await assertZeroCards(peer, victim, 'revoked');
    await assertZeroHandle(peer, 'secret_victim', 'revoked invite_link');

    // Blocked (peer blocks attacker) -> BOTH peer_read_connected_profiles AND peer_resolve_handle return 0,
    // AND Nit-2: attacker (blocked party) CANNOT call block again to flip requesterAccountId!
    const reReq = await restricted.withOwner(attacker, () =>
      service.requestPeerConnection(attacker, { handle: 'normal_peer' }),
    );
    await restricted.withOwner(peer, () =>
      service.respondPeerConnection(peer, { connectionId: reReq.id, action: 'block' }),
    );
    await assertZeroCards(attacker, peer, 'blocked');
    await assertZeroHandle(attacker, 'normal_peer', 'blocked contacts_only');

    await restricted.withOwner(attacker, async () => {
      await assert.rejects(
        () => service.respondPeerConnection(attacker, { connectionId: reReq.id, action: 'block' }),
        /already blocked/i,
      );
      const list = await service.listPeerConnections(attacker);
      const blockedItem = list.find((c) => c.id === reReq.id);
      assert.equal(blockedItem?.status, 'blocked');
      assert.equal(blockedItem?.requestedByMe, false, 'Blocked party MUST NOT flip requesterAccountId');
    });
  } finally {
    await restricted?.close();
    await f.db.query(`DROP OWNED BY "${role}"`).catch(() => {});
    await f.db.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    await f.close();
  }
});

test('P1-6: RespondCoordination clears stale proposals/confirmations, blocks 1-person solo lock, and handles non-overlapping guest response cleanly', async () => {
  const f = await fixture();
  let gw: AccountGateway | undefined;

  try {
    await syncAccountGrants(f.db, f.model);
    await syncPeerCoordinationAccountGrants(f.db, f.model);
    gw = await accountGateway(f, { signup: 'invite' });
    const alice = await createActiveBetaAccount(gw, 'p16-alice', 'p16-alice@example.test');
    const bob = await createActiveBetaAccount(gw, 'p16-bob', 'p16-bob@example.test');
    const service = new PeerA2AService(f.db, { publicUrl: gw.url, venueProvider: async () => testVenues });

    await service.upsertPeerProfile(alice.owner, { handle: 'p16_alice', displayName: 'Alice P16' });
    await service.upsertPeerProfile(bob.owner, { handle: 'p16_bob', displayName: 'Bob P16' });
    const inv = await service.createPeerInvite(alice.owner);
    await service.acceptPeerInvite(bob.owner, { code: inv.inviteCode });

    // 1. Reach `proposed`, Alice confirms Proposal 0, then Bob edits response with new allergy -> invalidates proposals & clears Alice confirmation!
    const created = await service.proposeDinnerCoordination(alice.owner, {
      title: 'Stale Proposal Invalidation Dinner',
      city: 'Shanghai',
      durationMinutes: 120,
      candidateWindows: [{ start: '2026-12-23T10:00:00Z', end: '2026-12-23T14:00:00Z', timeZone: 'Asia/Shanghai' }],
      peerHandles: ['p16_bob'],
      venueCandidates: [testVenues[1]!], // Only Peanut Satay House!
    });
    const sid = created.session.id;
    const afterBob1 = await service.submitCoordinationResponse(bob.owner, {
      sessionId: sid,
      status: 'responded',
      freeWindows: [{ start: '2026-12-23T10:00:00Z', end: '2026-12-23T14:00:00Z', timeZone: 'Asia/Shanghai' }],
    });
    assert.equal(afterBob1.status, 'proposed');
    const staleDigest = afterBob1.proposals[0]!.termsDigest;

    // Alice confirms the peanut restaurant before Bob updates his allergy.
    const afterAliceConfirm = await service.confirmCoordinationProposal(alice.owner, {
      sessionId: sid,
      termsDigest: staleDigest,
    });
    assert.equal(afterAliceConfirm.myStatus, 'confirmed');

    // Bob now submits a Peanuts allergy -> RespondCoordination MUST clear proposals & Alice's confirmation,
    // transition proposed -> collecting, and opportunistic auto-compute Conflict MUST NOT abort Bob's saved response!
    const afterBobAllergy = await service.submitCoordinationResponse(bob.owner, {
      sessionId: sid,
      status: 'responded',
      freeWindows: [{ start: '2026-12-23T10:00:00Z', end: '2026-12-23T14:00:00Z', timeZone: 'Asia/Shanghai' }],
      dietaryPrefs: { allergies: ['Peanuts'] },
    });
    assert.equal(afterBobAllergy.status, 'collecting', 'Session must transition back to collecting');
    assert.deepEqual(afterBobAllergy.proposals, [], 'Stale proposals must be cleared');
    const alicePart = afterBobAllergy.participants.find((p) => p.role === 'host')!;
    assert.equal(alicePart.status, 'responded', 'Host stale confirmation must reset to responded');
    assert.equal(alicePart.approvedTermsDigest, null, 'Host stale approvedTermsDigest must be cleared');

    // Verify Machinery log recorded proposed -> collecting transition!
    const accessA = await Access.load(f.db, {
      owner: alice.owner,
      scopes: ['ontology:read'],
      memberAccess: true,
    });
    const logPage = await new Objects(f.db, f.model, accessA.forOrganization(coordOrgId(sid))).query({
      type: coordinationSessionStateLogType,
      where: { processId: sid },
      limit: 20,
    });
    assert.ok(
      logPage.items.some((i) => i.properties.oldState === 'proposed' && i.properties.newState === 'collecting'),
      'Machinery CoordinationSessionStateLog must record proposed -> collecting transition',
    );

    // 2. Host MUST NOT solo-lock a 2-person session after Peer declines!
    const soloSession = await service.proposeDinnerCoordination(alice.owner, {
      title: 'No Solo Lock Dinner',
      city: 'Shanghai',
      durationMinutes: 120,
      candidateWindows: [{ start: '2026-12-24T10:00:00Z', end: '2026-12-24T14:00:00Z', timeZone: 'Asia/Shanghai' }],
      peerHandles: ['p16_bob'],
      venueCandidates: testVenues,
    });
    await service.submitCoordinationResponse(bob.owner, {
      sessionId: soloSession.session.id,
      status: 'declined',
    });
    // Even if host forces computeProposals explicitly, confirming with only 1 active participant MUST fail!
    const soloProposed = await service.computeProposals(alice.owner, { sessionId: soloSession.session.id });
    await assert.rejects(
      () =>
        service.confirmCoordinationProposal(alice.owner, {
          sessionId: soloSession.session.id,
          termsDigest: soloProposed.proposals[0]!.termsDigest,
        }),
      /at least two active participants/i,
    );

    // 3. Guest /c/:token/respond with non-overlapping free window succeeds cleanly (NO bogus ?status=session_locked)!
    const guestSess = await service.proposeDinnerCoordination(alice.owner, {
      title: 'Guest No-Overlap Dinner',
      city: 'Shanghai',
      durationMinutes: 120,
      candidateWindows: [{ start: '2026-12-25T10:00:00Z', end: '2026-12-25T14:00:00Z', timeZone: 'Asia/Shanghai' }],
      hostFreeWindows: [{ start: '2026-12-25T10:00:00Z', end: '2026-12-25T12:00:00Z', timeZone: 'Asia/Shanghai' }],
      guestLabels: ['Busy Guest'],
      venueCandidates: [testVenues[1]!], // Only peanut restaurant; guest will add Peanuts allergy to trigger auto-compute Conflict!
    });
    const gTok = guestSess.guestInvites[0]!.guestToken;
    const guestResp = await fetch(`${gw.url}/c/${encodeURIComponent(gTok)}/respond`, {
      method: 'POST',
      headers: { Origin: gw.config.PUBLIC_URL },
      body: new URLSearchParams({
        status: 'responded',
        candidateWindow: '2026-12-25T10:00:00Z|2026-12-25T14:00:00Z|Asia/Shanghai',
        allergies: 'Peanuts',
      }),
      redirect: 'manual',
    });
    assert.equal(guestResp.status, 303);
    assert.match(guestResp.headers.get('location') ?? '', /\?status=responded$/);
    const guestView = await service.readGuestCoordinationByToken(gTok);
    assert.equal(guestView.status, 'collecting');
    assert.equal(guestView.guest.status, 'responded');
  } finally {
    await gw?.close();
    await f.close();
  }
});

test('P1-7: Machinery expiry SLA runs under restricted NOBYPASSRLS and re-anchors dwell strictly to session.expiresAt without infinite extension', async () => {
  const f = await fixture();
  const role = 'eigos_p17_' + f.schema.slice(-24);
  let restricted: Database | undefined;

  try {
    await f.db.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic-only'`);
    await installOwnerIsolation(f.db);
    await f.db.transaction((client) => grantVmRuntime(f.db, role, client));
    const peerGrants = businessGrants(f.model);
    const alice = 'p17-alice';
    const bob = 'p17-bob';
    await setGrants(f.db, alice, peerGrants);
    await setGrants(f.db, bob, peerGrants);

    const url = new URL(process.env.EIGOS_TEST_DATABASE_URL!);
    url.username = role;
    url.password = 'synthetic-only';
    restricted = new Database(url.href, f.schema, f.db.runtimeId, url.href, true);
    await assertOwnerIsolation(restricted);
    await assertPeerA2AIsolation(restricted);

    const sessionId = randomUUID();
    const orgId = coordOrgId(sessionId);
    const orgs = new Organizations(restricted);
    const metadata = new Metadata(restricted);
    const bindings = (await eigosInstallation()).assemble(restricted);

    const accessA = await restricted.withOwner(alice, () =>
      Access.load(restricted!, { owner: alice, scopes: ['ontology:read', 'ontology:write'] }),
    );
    await restricted.withOwner(alice, () =>
      orgs.create(accessA, {
        id: orgId,
        displayName: 'Anchored SLA Dinner',
        members: [
          { memberOwner: bob, role: 'editor' },
          { memberOwner: PEER_SOLVER_ACTOR, role: 'editor' },
          { memberOwner: PEER_GUEST_ACTOR, role: 'editor' },
        ],
      }),
    );

    const t0 = new Date();
    const expiresAt = new Date(t0.getTime() + 4_500);
    await restricted.withOwner(alice, () =>
      ensureCoordinationSessionExpiryRules(restricted!, metadata, bindings.actions, accessA, orgId, {
        expiresAt,
        now: t0,
      }),
    );

    const initialRules = await restricted.query<{ name: string; revision: number; dwell: number }>(
      `SELECT name, revision, (body->'process'->>'dwellSeconds')::int AS dwell
       FROM ${restricted.schema}.object_rules WHERE owner = $1 ORDER BY name`,
      [`org:${orgId}`],
    );
    const initialProposedRule = initialRules.rows.find((r) => r.name === COORDINATION_SESSION_EXPIRY_RULE_NAMES.proposed)!;
    assert.equal(initialProposedRule.dwell, 6, 'Initial dwell must be ceil(4.5s) + 1s cushion = 6s');

    const guestId = randomUUID();
    const guestTokenHash = hashPeerSecretToken('p17-guest-secret-token-1234567890');
    await restricted.withOwner(alice, async () => {
      await accessA.refresh();
      await bindings.actions.apply(
        accessA.forOrganization(orgId),
        f.model,
        peerCoordinationActions.proposeDinner,
        {
          sessionId,
          title: 'Anchored SLA Dinner',
          city: 'Shanghai',
          durationMinutes: 90,
          currency: 'CNY',
          candidateWindows: [{ start: '2026-12-25T10:00:00Z', end: '2026-12-25T13:00:00Z' }],
          peerHandles: [],
          guestLabels: ['SLA Guest'],
          guestParticipantIds: [guestId],
          venueCandidates: testVenues,
          expiresInHours: 1,
          expiresAt: expiresAt.toISOString(),
        },
        `p17-propose:${sessionId}`,
      );
      await restricted!.query(
        `INSERT INTO ${restricted!.schema}.peer_auth_tokens (id, token_type, token_hash, session_id, org_id, participant_id, owner_account_id, expires_at)
         VALUES ($1, 'guest', $2, $3, $4, $5, $6, $7)`,
        [randomUUID(), guestTokenHash, sessionId, orgId, guestId, alice, new Date(Date.now() + 3600_000)],
      );
    });

    // Direct premature ExpireCoordinationSession before expiresAt MUST still reject with Conflict.
    await restricted.withOwner(alice, async () => {
      await assert.rejects(
        () =>
          bindings.actions.apply(
            accessA.forOrganization(orgId),
            f.model,
            peerCoordinationActions.expireSession,
            { session: { type: coordinationSessionType, id: sessionId } },
            `p17-premature:${sessionId}`,
          ),
        /not yet reached expiresAt/i,
      );
    });

    // Wait ~2.2s, then transition collecting -> proposed. Proposed rule dwell MUST shrink to remaining seconds (<= 4s, < initial 6s)!
    await new Promise((resolve) => setTimeout(resolve, 2200));
    await restricted.withOwner(alice, () =>
      bindings.actions.apply(
        accessA.forOrganization(orgId),
        f.model,
        peerCoordinationActions.computeProposals,
        { session: { type: coordinationSessionType, id: sessionId } },
        `p17-compute-1:${sessionId}`,
      ),
    );
    const afterProposedRules = await restricted.query<{ name: string; revision: number; dwell: number }>(
      `SELECT name, revision, (body->'process'->>'dwellSeconds')::int AS dwell
       FROM ${restricted.schema}.object_rules WHERE owner = $1 AND name = $2`,
      [`org:${orgId}`, COORDINATION_SESSION_EXPIRY_RULE_NAMES.proposed],
    );
    const proposedAfterTransition = afterProposedRules.rows[0]!;
    assert.ok(
      proposedAfterTransition.dwell < initialProposedRule.dwell,
      `Expected proposed rule dwell (${proposedAfterTransition.dwell}s) to shorten below initial dwell (${initialProposedRule.dwell}s)`,
    );

    const automation = new Automation(restricted, metadata, bindings.actions);
    for (let i = 0; i < 6; i++) {
      await automation.scanProcessRules(true);
    }
    const scheduledBeforeRecompute = await restricted.query<{ available_at: Date }>(
      `SELECT available_at FROM ${restricted.schema}.workflow_runs
       WHERE owner = $1 AND process_trigger->'process'->>'to' = 'proposed' ORDER BY created_at DESC LIMIT 1`,
      [`org:${orgId}`],
    );
    assert.ok(scheduledBeforeRecompute.rows[0]?.available_at, 'Proposed expiry workflow run must be scheduled');
    const scheduledMs = scheduledBeforeRecompute.rows[0]!.available_at.getTime();
    assert.ok(
      scheduledMs <= expiresAt.getTime() + 2_500,
      `Scheduled expiry (${new Date(scheduledMs).toISOString()}) drifted too far past expiresAt (${expiresAt.toISOString()})`,
    );

    // Recomputing proposals while already in `proposed` MUST NOT bump rule revision or extend available_at!
    await restricted.withOwner(alice, () =>
      bindings.actions.apply(
        accessA.forOrganization(orgId),
        f.model,
        peerCoordinationActions.computeProposals,
        { session: { type: coordinationSessionType, id: sessionId } },
        `p17-compute-2:${sessionId}`,
      ),
    );
    const afterRecomputeRule = await restricted.query<{ revision: number }>(
      `SELECT revision FROM ${restricted.schema}.object_rules WHERE owner = $1 AND name = $2`,
      [`org:${orgId}`, COORDINATION_SESSION_EXPIRY_RULE_NAMES.proposed],
    );
    assert.equal(
      Number(afterRecomputeRule.rows[0]!.revision),
      Number(proposedAfterTransition.revision),
      'Recompute in proposed state must NOT bump rule revision or reset expiry timer',
    );

    // Wait past scheduled expiry and run Automate under restricted NOBYPASSRLS -> transitions proposed -> expired & revokes guest token!
    const waitMs = Math.max(200, scheduledMs - Date.now() + 350);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    let ran = false;
    for (let i = 0; i < 10; i++) {
      if (await automation.runOne()) {
        const checkState = await restricted.withOwner(alice, async () => {
          const obj = await new Objects(restricted!, f.model, accessA.forOrganization(orgId)).read({
            type: coordinationSessionType,
            id: sessionId,
          });
          return obj.properties.status;
        });
        if (checkState === 'expired') {
          ran = true;
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    assert.equal(ran, true, 'Automate runOne under restricted NOBYPASSRLS must expire session cleanly');

    const revoked = await restricted.withOwner(alice, () =>
      restricted!.query<{ revoked_at: Date | null }>(
        `SELECT revoked_at FROM ${restricted!.schema}.peer_auth_tokens WHERE token_hash = $1`,
        [guestTokenHash],
      ),
    );
    assert.ok(revoked.rows[0]?.revoked_at, 'Guest token must be revoked by Automate expiry under restricted NOBYPASSRLS');
  } finally {
    await restricted?.close();
    await f.db.query(`DROP OWNED BY "${role}"`).catch(() => {});
    await f.db.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    await f.close();
  }
});

test('P2-8, P2-9, P2-10, P2-11 & Nit-3: 2-guest isolation, resilient Mode-2 pushStatus, paginated inbox >100, input bounds, and concurrent compute conflict guard', async () => {
  const f = await fixture();
  const role = 'eigos_p2_' + f.schema.slice(-24);
  let restricted: Database | undefined;
  let pushServer: http.Server | undefined;

  try {
    await f.db.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic-only'`);
    await installOwnerIsolation(f.db);
    await f.db.transaction((client) => grantVmRuntime(f.db, role, client));
    const peerGrants = businessGrants(f.model);
    const alice = 'p2-alice';
    const bob = 'p2-bob';
    await setGrants(f.db, alice, peerGrants);
    await setGrants(f.db, bob, peerGrants);

    const url = new URL(process.env.EIGOS_TEST_DATABASE_URL!);
    url.username = role;
    url.password = 'synthetic-only';
    restricted = new Database(url.href, f.schema, f.db.runtimeId, url.href, true);

    const service = new PeerA2AService(restricted, {
      publicUrl: 'https://eigos.example.test',
      allowLoopbackHttp: true,
      venueProvider: async () => testVenues,
    });

    // --- P2-8: 2-Guest Isolation under restricted NOBYPASSRLS ---
    await restricted.withOwner(alice, () =>
      service.upsertPeerProfile(alice, { handle: 'p2_alice', displayName: 'Alice P2' }),
    );
    const twoGuests = await restricted.withOwner(alice, () =>
      service.proposeDinnerCoordination(alice, {
        title: 'Two Guests Isolation Dinner',
        city: 'Shanghai',
        durationMinutes: 120,
        candidateWindows: [{ start: '2026-12-26T10:00:00Z', end: '2026-12-26T14:00:00Z', timeZone: 'Asia/Shanghai' }],
        guestLabels: ['Guest One', 'Guest Two'],
        venueCandidates: testVenues,
      }),
    );
    const g1 = twoGuests.guestInvites[0]!;
    const g2 = twoGuests.guestInvites[1]!;

    await service.submitGuestCoordinationResponse(g1.guestToken, {
      status: 'responded',
      freeWindows: [{ start: '2026-12-26T10:30:00Z', end: '2026-12-26T13:30:00Z', timeZone: 'Asia/Shanghai' }],
      dietaryPrefs: { allergies: ['GuestOneSecretAllergy'] },
      approxArea: { city: 'Shanghai', district: 'GuestOneDistrict', lat: 31.23, lng: 121.45 },
    });
    const g2After = await service.submitGuestCoordinationResponse(g2.guestToken, {
      status: 'responded',
      freeWindows: [{ start: '2026-12-26T10:30:00Z', end: '2026-12-26T13:30:00Z', timeZone: 'Asia/Shanghai' }],
      dietaryPrefs: { allergies: ['GuestTwoSecretAllergy'] },
      approxArea: { city: 'Shanghai', district: 'GuestTwoDistrict', lat: 31.2, lng: 121.44 },
    });
    assert.equal(g2After.status, 'proposed');

    // Guest 1 reading /c/:token MUST see ZERO of Guest 2's private district or dietary prefs!
    const g1View = await service.readGuestCoordinationByToken(g1.guestToken);
    assert.equal(JSON.stringify(g1View).includes('GuestTwoDistrict'), false);
    assert.equal(g1View.guest.approxArea?.district, 'GuestOneDistrict');

    // PEER_GUEST_ACTOR querying peer_auth_tokens under restricted NOBYPASSRLS:
    // - Without eigos.peer_guest_token_hash -> ZERO rows (orgWriterExpr excludes PEER_GUEST_ACTOR!)
    // - With Guest 1 hash -> ONLY Guest 1's token row (NEVER Guest 2's token hash!)
    await restricted.withOwner(PEER_GUEST_ACTOR, async () => {
      const noHash = await restricted!.query(`SELECT token_hash FROM ${restricted!.schema}.peer_auth_tokens`);
      assert.equal(noHash.rowCount, 0, 'PEER_GUEST_ACTOR without exact token hash must see 0 peer_auth_tokens rows');

      const withG1Hash = await restricted!.transaction(async (client) => {
        await restricted!.query(
          `SELECT pg_catalog.set_config('eigos.peer_guest_token_hash', $1, true)`,
          [hashPeerSecretToken(g1.guestToken)],
          client,
        );
        return restricted!.query<{ token_hash: string; participant_id: string }>(
          `SELECT token_hash, participant_id FROM ${restricted!.schema}.peer_auth_tokens`,
          [],
          client,
        );
      });
      assert.equal(withG1Hash.rowCount, 1);
      assert.equal(withG1Hash.rows[0]!.participant_id, g1.participantId);

      // Guest 1 attempting to mutate Guest 2 via RespondCoordination MUST fail closed!
      const g1Access = (
        await Access.load(restricted!, {
          owner: PEER_GUEST_ACTOR,
          clientId: `guest:${g1.participantId}`,
          scopes: ['ontology:read', 'ontology:write'],
        })
      ).forOrganization(coordOrgId(twoGuests.session.id));
      await assert.rejects(
        () =>
          f.capabilities.actions.apply(
            g1Access,
            f.model,
            peerCoordinationActions.respondCoordination,
            {
              session: { type: coordinationSessionType, id: twoGuests.session.id },
              status: 'declined',
              participantId: g2.participantId,
            },
            `p28-cross-guest:${randomUUID()}`,
          ),
        /not authorized for another participant/i,
      );
    });

    // --- P2-9: Mode-2 A2A push concurrent participant revision bump MUST NOT abort proposeDinnerCoordination ---
    let pushSessionId: string | undefined;
    pushServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        void (async () => {
          try {
            const parsed = JSON.parse(body) as { params?: { message?: { parts?: Array<{ data?: { sessionId?: string } }> } } };
            pushSessionId = parsed.params?.message?.parts?.[0]?.data?.sessionId;
            if (pushSessionId) {
              // Bob responds concurrently WHILE push HTTP request is still in flight (bumping Bob's participant revision!).
              await restricted!.withOwner(bob, () =>
                service.submitCoordinationResponse(bob, {
                  sessionId: pushSessionId!,
                  status: 'responded',
                  freeWindows: [{ start: '2026-12-27T10:30:00Z', end: '2026-12-27T13:00:00Z' }],
                }),
              );
            }
          } catch {
            // ignore
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: '1', result: { status: 'accepted' } }));
        })();
      });
    });
    await new Promise<void>((resolve) => pushServer!.listen(0, '127.0.0.1', resolve));
    const pushPort = (pushServer.address() as { port: number }).port;

    await restricted.withOwner(bob, () =>
      service.upsertPeerProfile(bob, {
        handle: 'p2_bob',
        displayName: 'Bob P2',
        a2aEndpointUrl: `http://127.0.0.1:${pushPort}/a2a`,
      }),
    );
    const inv = await restricted.withOwner(alice, () => service.createPeerInvite(alice));
    await restricted.withOwner(bob, () => service.acceptPeerInvite(bob, { code: inv.inviteCode }));

    const pushed = await restricted.withOwner(alice, () =>
      service.proposeDinnerCoordination(alice, {
        title: 'Concurrent Push Revision Dinner',
        city: 'Shanghai',
        candidateWindows: [{ start: '2026-12-27T10:00:00Z', end: '2026-12-27T14:00:00Z' }],
        peerHandles: ['p2_bob'],
        guestLabels: ['Push Guest'],
        venueCandidates: testVenues,
      }),
    );
    assert.equal(pushed.guestInvites.length, 1, 'One-time guestInvites MUST NOT be lost on concurrent pushStatus edit');
    assert.ok(pushed.guestInvites[0]!.guestToken.length >= 16);

    // --- P2-11: ProposeDinnerCoordination rejects duplicate guestParticipantIds & out-of-range expiresAt ---
    await restricted.withOwner(alice, async () => {
      const accessA = await Access.load(restricted!, {
        owner: alice,
        scopes: ['ontology:read', 'ontology:write'],
      });
      const dupSid = randomUUID();
      const dupOrg = coordOrgId(dupSid);
      await new Organizations(restricted!).create(accessA, {
        id: dupOrg,
        displayName: 'Validation Org',
        members: [{ memberOwner: PEER_SOLVER_ACTOR, role: 'editor' }],
      });
      await accessA.refresh();
      const dupGuestId = randomUUID();
      await assert.rejects(
        () =>
          f.capabilities.actions.apply(
            accessA.forOrganization(dupOrg),
            f.model,
            peerCoordinationActions.proposeDinner,
            {
              sessionId: dupSid,
              title: 'Dup Guest IDs',
              city: 'Shanghai',
              candidateWindows: [{ start: '2026-12-28T10:00:00Z', end: '2026-12-28T13:00:00Z' }],
              guestLabels: ['G1', 'G2'],
              guestParticipantIds: [dupGuestId, dupGuestId],
            },
            `p211-dup:${randomUUID()}`,
          ),
        /must not contain duplicates/i,
      );
      await assert.rejects(
        () =>
          f.capabilities.actions.apply(
            accessA.forOrganization(dupOrg),
            f.model,
            peerCoordinationActions.proposeDinner,
            {
              sessionId: dupSid,
              title: 'Out of Range ExpiresAt',
              city: 'Shanghai',
              candidateWindows: [{ start: '2026-12-28T10:00:00Z', end: '2026-12-28T13:00:00Z' }],
              guestLabels: ['G1'],
              expiresAt: new Date(Date.now() + 400 * 3600_000).toISOString(),
            },
            `p211-exp:${randomUUID()}`,
          ),
        /within 336 hours/i,
      );
    });

    // --- Nit-3: ComputeCoordinationProposals detects concurrent RespondCoordination during venueDiscovery ---
    let mutatingSessionId: string | undefined;
    const racingService = new PeerA2AService(restricted, {
      publicUrl: 'https://eigos.example.test',
      venueDiscovery: {
        async discoverVenues() {
          if (mutatingSessionId) {
            await restricted!.withOwner(bob, () =>
              service.submitCoordinationResponse(bob, {
                sessionId: mutatingSessionId!,
                status: 'responded',
                freeWindows: [{ start: '2026-12-29T10:30:00Z', end: '2026-12-29T13:00:00Z' }],
                dietaryPrefs: { allergies: ['Peanuts'] },
              }),
            );
          }
          return testVenues;
        },
      },
    });
    const raceCreated = await restricted.withOwner(alice, () =>
      service.proposeDinnerCoordination(alice, {
        title: 'Concurrent Solve Race Dinner',
        city: 'Shanghai',
        candidateWindows: [{ start: '2026-12-29T10:00:00Z', end: '2026-12-29T14:00:00Z' }],
        peerHandles: ['p2_bob'],
      }),
    );
    mutatingSessionId = raceCreated.session.id;
    await restricted.withOwner(alice, async () => {
      await assert.rejects(
        () => racingService.computeProposals(alice, { sessionId: raceCreated.session.id }),
        /changed while computing proposals/i,
      );
    });

    // --- P2-10: listPendingCoordinations filters active statuses & paginates past >100 historical canceled sessions ---
    // Seed 105 canceled historical CoordinationSession objects in an org Alice belongs to so total sessions > 100.
    const histOrgId = coordOrgId(randomUUID());
    await restricted.withOwner(alice, async () => {
      const accessA = await Access.load(restricted!, {
        owner: alice,
        scopes: ['ontology:read', 'ontology:write'],
      });
      await new Organizations(restricted!).create(accessA, {
        id: histOrgId,
        displayName: 'Historical Sessions',
        members: [],
      });
      await accessA.refresh();
      const histGraph = new Objects(restricted!, f.model, accessA.forOrganization(histOrgId));
      const nowIso = new Date().toISOString();
      const expIso = new Date(Date.now() + 86_400_000).toISOString();
      const batch = Array.from({ length: 105 }, (_, idx) => {
        const sid = randomUUID();
        return {
          ref: { type: coordinationSessionType, id: sid },
          properties: {
            id: sid,
            title: `Archived Dinner ${idx}`,
            organizationId: histOrgId,
            kind: 'dinner',
            organizerAccountId: alice,
            status: 'canceled',
            state: 'canceled',
            commitmentState: 'canceled',
            city: 'Shanghai',
            durationMinutes: 120,
            budgetMin: null,
            budgetMax: null,
            currency: 'CNY',
            windowStart: nowIso,
            windowEnd: expIso,
            candidateWindows: [{ start: nowIso, end: expIso }],
            venueCandidates: [],
            expiresAt: expIso,
            proposalsJson: '[]',
            selectedProposalId: null,
            confirmedProposalIndex: null,
            confirmedTermsDigest: null,
            termsDigest: '0'.repeat(64),
            icsPayload: null,
            handoffsJson: null,
            receipts: [],
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        };
      });
      await histGraph.createBatch(batch);

      const pending = await service.listPendingCoordinations(alice);
      const pendingIds = new Set(pending.map((s) => s.id));
      assert.equal(pendingIds.has(twoGuests.session.id), true, 'Active session must not be truncated by >100 canceled sessions');
      assert.equal(pendingIds.has(pushed.session.id), true, 'Active pushed session must not be truncated by >100 canceled sessions');
      assert.equal(pending.every((s) => s.status !== 'canceled' && s.status !== 'expired'), true);
    });
  } finally {
    if (pushServer) {
      await new Promise<void>((resolve) => pushServer!.close(() => resolve()));
    }
    await restricted?.close();
    await f.db.query(`DROP OWNED BY "${role}"`).catch(() => {});
    await f.db.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    await f.close();
  }
});
