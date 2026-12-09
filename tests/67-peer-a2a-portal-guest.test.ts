import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PeerA2AService, assertPeerA2AIsolation, type VenueCandidate } from '../packages/capabilities/peer-a2a/index.js';
import { syncAccountGrants } from '../packages/runtime/access.js';
import { syncPeerCoordinationAccountGrants } from '../packages/solutions/eigos/installation.js';
import { Database } from '../packages/runtime/database.js';
import { assertOwnerIsolation, installOwnerIsolation } from '../packages/runtime/owner-isolation.js';
import { grantVmRuntime } from '../packages/solutions/eigos/vm-role.js';
import { accountGateway, type AccountGateway } from './account-harness.js';
import { fixture } from './fixture.js';

const extractCookie = (response: Response, name: string) =>
  response.headers
    .getSetCookie()
    .find((entry) => entry.startsWith(`${name}=`))
    ?.split(';')[0] ?? '';

async function createApprovedMember(g: AccountGateway, sub: string, email: string) {
  const login = await g.login(sub, email);
  assert.ok(login.cookie, `Expected session cookie for ${sub}`);
  return { cookie: login.cookie, owner: g.owner(sub) };
}

test('Peer A2A /account UI: handle, HTTPS endpoint validation, one-time invite flash, connections & authenticated .ics', async () => {
  const f = await fixture();
  let g: AccountGateway | undefined;

  try {
    g = await accountGateway(f, { signup: 'open' });
    await syncAccountGrants(f.db, f.model);
    await syncPeerCoordinationAccountGrants(f.db, f.model);

    const alice = await createApprovedMember(g, 'portal-alice', 'portal-alice@example.test');
    const bob = await createApprovedMember(g, 'portal-bob', 'portal-bob@example.test');
    const carol = await createApprovedMember(g, 'portal-carol', 'portal-carol@example.test');
    const eve = await createApprovedMember(g, 'portal-eve', 'portal-eve@example.test');

    // 1. Approved Step 3 /account page displays the Peer A2A management panel with strict CSP.
    const initialRes = await fetch(`${g.url}/account`, { headers: { Cookie: alice.cookie } });
    assert.equal(initialRes.status, 200);
    const initialHtml = await initialRes.text();
    assert.match(initialHtml, /Agent 互联网络（Peer A2A）/);
    assert.match(initialHtml, /action="\/account\/peer\/profile"/);
    assert.match(initialHtml, /action="\/account\/peer\/invite"/);
    assert.match(initialHtml, /Hosted Inbox/);

    // 2. CSRF protection: missing or cross-origin POST to /account/peer/profile is rejected with 403.
    const missingOrigin = await fetch(`${g.url}/account/peer/profile`, {
      method: 'POST',
      headers: { Cookie: alice.cookie },
      body: new URLSearchParams({ handle: 'alice_01', displayName: 'Alice' }),
      redirect: 'manual',
    });
    assert.equal(missingOrigin.status, 403);

    const badOrigin = await g.form(
      'peer/profile',
      alice.cookie,
      new URLSearchParams({ handle: 'alice_01', displayName: 'Alice' }),
      'https://evil.example',
    );
    assert.equal(badOrigin.status, 403);

    // 3. Reject non-HTTPS A2A endpoint URL (HTTP must fail and not persist).
    const httpEndpointRes = await g.form(
      'peer/profile',
      alice.cookie,
      new URLSearchParams({
        handle: 'alice_01',
        displayName: 'Alice Chen',
        discoverability: 'contacts_only',
        a2aEndpointUrl: 'http://agent.insecure.example/a2a',
      }),
    );
    assert.equal(httpEndpointRes.status, 303);
    assert.equal(httpEndpointRes.headers.get('location'), '/account?status=peer_endpoint_invalid');

    const loopbackHttpRes = await g.form(
      'peer/profile',
      alice.cookie,
      new URLSearchParams({
        handle: 'alice_01',
        displayName: 'Alice Chen',
        discoverability: 'contacts_only',
        a2aEndpointUrl: 'http://127.0.0.1:9999/a2a',
      }),
    );
    assert.equal(loopbackHttpRes.status, 303);
    assert.equal(loopbackHttpRes.headers.get('location'), '/account?status=peer_endpoint_invalid');

    // Reject reserved handle.
    const reservedRes = await g.form(
      'peer/profile',
      alice.cookie,
      new URLSearchParams({
        handle: 'admin',
        displayName: 'Not Admin',
        discoverability: 'contacts_only',
      }),
    );
    assert.equal(reservedRes.status, 303);
    assert.equal(reservedRes.headers.get('location'), '/account?status=peer_profile_invalid');

    // 4. Register valid handles (including XSS payload in displayName to verify HTML escaping).
    const aliceSave = await g.form(
      'peer/profile',
      alice.cookie,
      new URLSearchParams({
        handle: '@Alice_Portal',
        displayName: 'Alice <script>alert("xss")</script>',
        discoverability: 'contacts_only',
        a2aEndpointUrl: 'https://alice-agent.example/a2a',
      }),
    );
    assert.equal(aliceSave.status, 303);
    assert.equal(aliceSave.headers.get('location'), '/account?status=peer_profile_saved');

    const aliceHtmlAfterSave = await g.page(alice.cookie);
    assert.match(aliceHtmlAfterSave, /value="alice_portal"/);
    assert.match(aliceHtmlAfterSave, /Federated Push/);
    assert.doesNotMatch(aliceHtmlAfterSave, /<script>alert\("xss"\)<\/script>/);
    assert.match(aliceHtmlAfterSave, /Alice &#60;script&#62;alert\(&#34;xss&#34;\)&#60;\/script&#62;/);

    // Duplicate handle rejected cleanly.
    const dupHandle = await g.form(
      'peer/profile',
      bob.cookie,
      new URLSearchParams({
        handle: 'ALICE_PORTAL',
        displayName: 'Impostor',
        discoverability: 'contacts_only',
      }),
    );
    assert.equal(dupHandle.status, 303);
    assert.equal(dupHandle.headers.get('location'), '/account?status=peer_handle_taken');

    // Bob and Carol register clean handles (clearing Alice's endpoint back to Hosted Inbox too).
    assert.equal(
      (
        await g.form(
          'peer/profile',
          alice.cookie,
          new URLSearchParams({
            handle: 'alice_portal',
            displayName: 'Alice Chen',
            discoverability: 'contacts_only',
            a2aEndpointUrl: '',
          }),
        )
      ).headers.get('location'),
      '/account?status=peer_profile_saved',
    );
    assert.equal(
      (
        await g.form(
          'peer/profile',
          bob.cookie,
          new URLSearchParams({
            handle: 'bob_portal',
            displayName: 'Bob Lin',
            discoverability: 'contacts_only',
          }),
        )
      ).headers.get('location'),
      '/account?status=peer_profile_saved',
    );
    assert.equal(
      (
        await g.form(
          'peer/profile',
          carol.cookie,
          new URLSearchParams({
            handle: 'carol_portal',
            displayName: 'Carol Wu',
            discoverability: 'contacts_only',
          }),
        )
      ).headers.get('location'),
      '/account?status=peer_profile_saved',
    );

    // 5. One-time invite flash UX: code displayed once via sealed cookie, cleared immediately on read.
    const inviteRes = await g.form('peer/invite', alice.cookie);
    assert.equal(inviteRes.status, 303);
    assert.equal(inviteRes.headers.get('location'), '/account?status=peer_invite_created');
    const flashCookie = extractCookie(inviteRes, '__Host-eigos-peer-invite');
    assert.ok(flashCookie, 'Expected sealed flash cookie for one-time peer invite');

    const firstView = await fetch(`${g.url}/account?status=peer_invite_created`, {
      headers: { Cookie: `${alice.cookie}; ${flashCookie}` },
    });
    assert.equal(firstView.status, 200);
    // Response clears the flash cookie so reload never shows it again.
    assert.ok(
      firstView.headers.getSetCookie().some((c) => c.startsWith('__Host-eigos-peer-invite=;')),
      'Expected GET /account to clear the one-time invite flash cookie',
    );
    const firstHtml = await firstView.text();
    const codeMatch = firstHtml.match(/id="peer-invite-code" readonly value="([A-Za-z0-9_-]{16,})"/);
    assert.ok(codeMatch?.[1], 'Expected one-time invite code in first /account render');
    const inviteCode = codeMatch[1];

    // Reload without flash cookie no longer renders the plaintext invite code.
    const reloadHtml = await g.page(alice.cookie);
    assert.doesNotMatch(reloadHtml, new RegExp(inviteCode));

    // 6. Bob redeems Alice's invite code; second redemption fails.
    const acceptRes = await g.form(
      'peer/accept-invite',
      bob.cookie,
      new URLSearchParams({ code: inviteCode }),
    );
    assert.equal(acceptRes.status, 303);
    assert.equal(acceptRes.headers.get('location'), '/account?status=peer_invite_accepted');

    const replayAccept = await g.form(
      'peer/accept-invite',
      carol.cookie,
      new URLSearchParams({ code: inviteCode }),
    );
    assert.equal(replayAccept.status, 303);
    assert.equal(replayAccept.headers.get('location'), '/account?status=peer_invite_invalid');

    // Both Alice & Bob see each other under connected peers on /account.
    const aliceAfterInvite = await g.page(alice.cookie);
    assert.match(aliceAfterInvite, /@bob_portal/);
    const bobAfterInvite = await g.page(bob.cookie);
    assert.match(bobAfterInvite, /@alice_portal/);

    // 7. Handle connection request + decline + re-request + accept flow via /account/peer/request & respond.
    const reqCarol = await g.form(
      'peer/request',
      alice.cookie,
      new URLSearchParams({ handle: '@carol_portal' }),
    );
    assert.equal(reqCarol.status, 303);
    assert.equal(reqCarol.headers.get('location'), '/account?status=peer_request_sent');

    const carolPendingHtml = await g.page(carol.cookie);
    assert.match(carolPendingHtml, /待处理的收件申请（1）/);
    const connIdMatch = carolPendingHtml.match(
      /action="\/account\/peer\/respond"[\s\S]*?name="connectionId" value="([0-9a-f-]{36})"/,
    );
    assert.ok(connIdMatch?.[1], 'Expected connectionId in Carol incoming request form');
    const connId = connIdMatch[1];

    // Decline first, then re-request and accept.
    const declineRes = await g.form(
      'peer/respond',
      carol.cookie,
      new URLSearchParams({ connectionId: connId, action: 'decline' }),
    );
    assert.equal(declineRes.status, 303);
    assert.equal(declineRes.headers.get('location'), '/account?status=peer_connection_updated');

    const reqAgain = await g.form(
      'peer/request',
      alice.cookie,
      new URLSearchParams({ handle: 'carol_portal' }),
    );
    assert.equal(reqAgain.status, 303);
    assert.equal(reqAgain.headers.get('location'), '/account?status=peer_request_sent');

    const acceptCarol = await g.form(
      'peer/respond',
      carol.cookie,
      new URLSearchParams({ connectionId: connId, action: 'accept' }),
    );
    assert.equal(acceptCarol.status, 303);
    assert.equal(acceptCarol.headers.get('location'), '/account?status=peer_connection_updated');

    const carolAcceptedHtml = await g.page(carol.cookie);
    assert.match(carolAcceptedHtml, /@alice_portal/);

    // 8. Create & confirm a dinner coordination between Alice & Bob; verify /account summary & authenticated .ics download.
    const peerService = new PeerA2AService(f.db, { publicUrl: g.config.PUBLIC_URL });
    const venue: VenueCandidate = {
      id: 'portal-venue-1',
      name: 'Bund Bistro',
      city: 'Shanghai',
      district: 'Huangpu',
      address: '88 Zhongshan East Rd',
      cuisines: ['Cantonese'],
      estimatedPerPersonMinor: 18_000,
      currency: 'CNY',
      rating: 4.8,
      lat: 31.23,
      lng: 121.49,
      provider: 'TableCheck',
      bookingUrl: 'https://booking.example.test/bund-bistro',
    };
    const proposed = await peerService.proposeDinnerCoordination(alice.owner, {
      title: 'Friday Team Dinner',
      city: 'Shanghai',
      candidateWindows: [
        { start: '2026-12-18T11:00:00Z', end: '2026-12-18T14:00:00Z', timeZone: 'Asia/Shanghai' },
      ],
      peerHandles: ['bob_portal'],
      venueCandidates: [venue],
    });
    const sessionId = proposed.session.id;

    // Before confirmation, .ics endpoint returns 404 even for participant.
    const preConfirmIcs = await fetch(`${g.url}/account/peer/coordinations/${sessionId}/ics`, {
      headers: { Cookie: alice.cookie },
    });
    assert.equal(preConfirmIcs.status, 404);

    const bobResp = await peerService.submitCoordinationResponse(bob.owner, {
      sessionId,
      status: 'responded',
      freeWindows: [{ start: '2026-12-18T11:00:00Z', end: '2026-12-18T13:30:00Z', timeZone: 'Asia/Shanghai' }],
      dietaryPrefs: { preferredCuisines: ['Cantonese'] },
    });
    const termsDigest = bobResp.proposals[0]!.termsDigest;
    await peerService.confirmCoordinationProposal(alice.owner, { sessionId, termsDigest });
    await peerService.confirmCoordinationProposal(bob.owner, { sessionId, termsDigest });

    // Alice's /account shows confirmed coordination, .ics link, and Route 1 restaurant/DiDi handoffs.
    const aliceConfirmedHtml = await g.page(alice.cookie);
    assert.match(aliceConfirmedHtml, /Friday Team Dinner/);
    assert.match(aliceConfirmedHtml, /Bund Bistro/);
    assert.match(aliceConfirmedHtml, new RegExp(`/account/peer/coordinations/${sessionId}/ics`));
    assert.match(aliceConfirmedHtml, /https:\/\/booking\.example\.test\/bund-bistro/);

    // Authenticated participant downloads RFC 5545 .ics with strict security headers.
    const icsRes = await fetch(`${g.url}/account/peer/coordinations/${sessionId}/ics`, {
      headers: { Cookie: bob.cookie },
    });
    assert.equal(icsRes.status, 200);
    assert.match(icsRes.headers.get('content-type') ?? '', /^text\/calendar; charset=utf-8/i);
    assert.match(icsRes.headers.get('content-disposition') ?? '', /^attachment; filename="/);
    assert.equal(icsRes.headers.get('cache-control'), 'no-store');
    assert.equal(icsRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(icsRes.headers.get('x-content-type-options'), 'nosniff');
    const icsText = await icsRes.text();
    assert.ok(icsText.includes('BEGIN:VCALENDAR'));
    assert.ok(icsText.includes('END:VCALENDAR'));

    // Unauthorized caller isolation: unauthenticated gets 401; non-participant Eve gets 404 and sees nothing on /account.
    const unauthIcs = await fetch(`${g.url}/account/peer/coordinations/${sessionId}/ics`);
    assert.equal(unauthIcs.status, 401);

    const eveIcs = await fetch(`${g.url}/account/peer/coordinations/${sessionId}/ics`, {
      headers: { Cookie: eve.cookie },
    });
    assert.ok(eveIcs.status === 403 || eveIcs.status === 404, `Expected 403/404 for Eve, got ${eveIcs.status}`);

    const eveHtml = await g.page(eve.cookie);
    assert.doesNotMatch(eveHtml, /Friday Team Dinner/);
    assert.doesNotMatch(eveHtml, /Bund Bistro/);
  } finally {
    await g?.close();
    await f.close();
  }
});

test('Guest web fallback /c/:token: security headers, 404 on invalid/canceled, XSS escaping, CSRF, termsDigest & .ics', async () => {
  const f = await fixture();
  let g: AccountGateway | undefined;

  try {
    const gw = await accountGateway(f, { signup: 'open' });
    g = gw;
    await syncAccountGrants(f.db, f.model);
    await syncPeerCoordinationAccountGrants(f.db, f.model);

    const host = await createApprovedMember(gw, 'guest-host', 'guest-host@example.test');
    const peerService = new PeerA2AService(f.db, { publicUrl: gw.config.PUBLIC_URL });
    await peerService.upsertPeerProfile(host.owner, {
      handle: 'host_chef',
      displayName: 'Chef <b>Host</b>',
      defaultArea: { city: 'Shanghai', district: 'Jingan', lat: 31.23, lng: 121.45 },
    });

    const xssTitle = 'Dinner <script>alert("title-xss")</script>';
    const xssGuestLabel = 'Guest <img src=x onerror=alert(1)>';
    const xssVenueName = 'Noodle House <svg onload=alert(2)>';

    const proposed = await peerService.proposeDinnerCoordination(host.owner, {
      title: xssTitle,
      city: 'Shanghai',
      durationMinutes: 120,
      budgetMinorMin: 10_000,
      budgetMinorMax: 25_000,
      currency: 'CNY',
      candidateWindows: [
        { start: '2026-12-20T10:00:00Z', end: '2026-12-20T14:00:00Z', timeZone: 'Asia/Shanghai' },
      ],
      guestLabels: [xssGuestLabel],
      venueCandidates: [
        {
          id: 'guest-venue-1',
          name: xssVenueName,
          city: 'Shanghai',
          district: 'Xuhui',
          address: '123 Hengshan Rd',
          cuisines: ['Cantonese', 'Seafood'],
          allergens: [],
          estimatedPerPersonMinor: 16_000,
          currency: 'CNY',
          rating: 4.9,
          lat: 31.2,
          lng: 121.44,
          provider: 'TableCheck',
          bookingUrl: 'https://reserve.example.test/noodle-house',
        },
      ],
    });
    const sessionId = proposed.session.id;
    const guestToken = proposed.guestInvites[0]!.guestToken;

    // 1. Invalid / unknown token returns styled HTML 404 (NEVER 401!) with all strict security headers.
    for (const badToken of ['short', 'x'.repeat(43)]) {
      const invalidRes = await fetch(`${gw.url}/c/${badToken}`);
      assert.equal(invalidRes.status, 404, `Invalid token ${badToken} must return 404, not 401`);
      assert.equal(invalidRes.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(invalidRes.headers.get('cache-control'), 'no-store');
      assert.equal(invalidRes.headers.get('x-robots-tag'), 'noindex, nofollow');
      assert.equal(invalidRes.headers.get('x-content-type-options'), 'nosniff');
      assert.match(invalidRes.headers.get('content-security-policy') ?? '', /default-src 'none'/);
      const invalidHtml = await invalidRes.text();
      assert.match(invalidHtml, /邀请链接无效或已失效/);
    }

    // 2. Valid token returns 200 with strict security headers, strict CSP, escaped XSS payloads, and /account CTA.
    const validRes = await fetch(`${g.url}/c/${encodeURIComponent(guestToken)}`);
    assert.equal(validRes.status, 200);
    assert.equal(validRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(validRes.headers.get('cache-control'), 'no-store');
    assert.equal(validRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(validRes.headers.get('x-content-type-options'), 'nosniff');
    const csp = validRes.headers.get('content-security-policy') ?? '';
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /form-action 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /base-uri 'none'/);
    assert.doesNotMatch(csp, /script-src/);

    const guestHtml = await validRes.text();
    assert.doesNotMatch(guestHtml, /<script>alert\("title-xss"\)<\/script>/);
    assert.doesNotMatch(guestHtml, /<img src=x onerror=alert\(1\)>/);
    assert.match(guestHtml, /&#60;script&#62;alert\(&#34;title-xss&#34;\)&#60;\/script&#62;/);
    assert.match(guestHtml, /&#60;img src=x onerror=alert\(1\)&#62;/);
    assert.match(guestHtml, /注册 EIGOS 拥有你自己的个人 Agent/);

    // 3. POST /c/:token/respond enforces sameOrigin (rejects missing & mismatched Origin with 403).
    const noOriginRespond = await fetch(`${g.url}/c/${encodeURIComponent(guestToken)}/respond`, {
      method: 'POST',
      body: new URLSearchParams({
        status: 'responded',
        candidateWindow: '2026-12-20T10:00:00Z|2026-12-20T14:00:00Z|Asia/Shanghai',
      }),
      redirect: 'manual',
    });
    assert.equal(noOriginRespond.status, 403);

    const wrongOriginRespond = await fetch(`${g.url}/c/${encodeURIComponent(guestToken)}/respond`, {
      method: 'POST',
      headers: { Origin: 'https://attacker.example' },
      body: new URLSearchParams({
        status: 'responded',
        candidateWindow: '2026-12-20T10:00:00Z|2026-12-20T14:00:00Z|Asia/Shanghai',
      }),
      redirect: 'manual',
    });
    assert.equal(wrongOriginRespond.status, 403);

    // Valid Origin submits structured response -> redirects 303 to ?status=responded & computes proposals!
    const respondRes = await fetch(`${g.url}/c/${encodeURIComponent(guestToken)}/respond`, {
      method: 'POST',
      headers: { Origin: g.config.PUBLIC_URL },
      body: new URLSearchParams({
        status: 'responded',
        candidateWindow: '2026-12-20T10:00:00Z|2026-12-20T14:00:00Z|Asia/Shanghai',
        preferredCuisines: 'Cantonese',
        allergies: 'peanuts',
        exclusions: 'cilantro',
        maxBudget: '200',
        areaCity: 'Shanghai',
        areaDistrict: 'Xuhui',
      }),
      redirect: 'manual',
    });
    assert.equal(respondRes.status, 303);
    assert.equal(
      respondRes.headers.get('location'),
      `/c/${encodeURIComponent(guestToken)}?status=responded`,
    );

    // Reloading guest page now shows computed proposal with escaped venue name and hidden termsDigest.
    const proposedRes = await fetch(`${g.url}/c/${encodeURIComponent(guestToken)}?status=responded`);
    assert.equal(proposedRes.status, 200);
    const proposedHtml = await proposedRes.text();
    assert.doesNotMatch(proposedHtml, /<svg onload=alert\(2\)>/);
    assert.match(proposedHtml, /Noodle House &#60;svg onload=alert\(2\)&#62;/);
    const digestMatch = proposedHtml.match(/name="termsDigest" value="([a-f0-9]{64})"/);
    assert.ok(digestMatch?.[1], 'Expected canonical 64-hex termsDigest in guest confirmation form');
    const validTermsDigest = digestMatch[1];

    // 4. POST /c/:token/confirm rejects tampered termsDigest (both malformed and mismatched 64-hex).
    const tamperedHex = validTermsDigest.startsWith('a')
      ? `b${validTermsDigest.slice(1)}`
      : `a${validTermsDigest.slice(1)}`;
    for (const badDigest of ['not-a-digest', tamperedHex]) {
      const badConfirm = await fetch(`${gw.url}/c/${encodeURIComponent(guestToken)}/confirm`, {
        method: 'POST',
        headers: { Origin: gw.config.PUBLIC_URL },
        body: new URLSearchParams({ termsDigest: badDigest }),
        redirect: 'manual',
      });
      assert.equal(badConfirm.status, 303);
      assert.equal(
        badConfirm.headers.get('location'),
        `/c/${encodeURIComponent(guestToken)}?status=terms_mismatch`,
      );
    }

    // Verify guest was NOT confirmed after tampered digest attempts.
    const afterTamper = await peerService.readGuestCoordinationByToken(guestToken);
    assert.equal(afterTamper.guest.approvedTermsDigest, null);
    assert.notEqual(afterTamper.guest.status, 'confirmed');

    // Before confirmation, /c/:token/ics returns 404.
    const preIcs = await fetch(`${g.url}/c/${encodeURIComponent(guestToken)}/ics`);
    assert.equal(preIcs.status, 404);

    // 5. Confirm with matching termsDigest (guest + host) -> locks session with .ics and Route 1 handoffs!
    const goodConfirm = await fetch(`${g.url}/c/${encodeURIComponent(guestToken)}/confirm`, {
      method: 'POST',
      headers: { Origin: g.config.PUBLIC_URL },
      body: new URLSearchParams({ termsDigest: validTermsDigest }),
      redirect: 'manual',
    });
    assert.equal(goodConfirm.status, 303);
    assert.equal(
      goodConfirm.headers.get('location'),
      `/c/${encodeURIComponent(guestToken)}?status=confirmed`,
    );

    await peerService.confirmCoordinationProposal(host.owner, {
      sessionId,
      termsDigest: validTermsDigest,
    });

    const confirmedPageRes = await fetch(`${g.url}/c/${encodeURIComponent(guestToken)}?status=confirmed`);
    assert.equal(confirmedPageRes.status, 200);
    const confirmedHtml = await confirmedPageRes.text();
    assert.match(confirmedHtml, /已锁定最终方案/);
    assert.match(confirmedHtml, new RegExp(`/c/${encodeURIComponent(guestToken)}/ics`));
    assert.match(confirmedHtml, /https:\/\/reserve\.example\.test\/noodle-house/);
    assert.match(confirmedHtml, /注册 EIGOS 拥有你自己的个人 Agent/);

    // 6. GET /c/:token/ics returns valid RFC 5545 VCALENDAR with no-referrer + no-store + noindex.
    const guestIcsRes = await fetch(`${g.url}/c/${encodeURIComponent(guestToken)}/ics`);
    assert.equal(guestIcsRes.status, 200);
    assert.match(guestIcsRes.headers.get('content-type') ?? '', /^text\/calendar; charset=utf-8/i);
    assert.match(guestIcsRes.headers.get('content-disposition') ?? '', /^attachment; filename="/);
    assert.equal(guestIcsRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(guestIcsRes.headers.get('cache-control'), 'no-store');
    assert.equal(guestIcsRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(guestIcsRes.headers.get('x-content-type-options'), 'nosniff');
    const guestIcs = await guestIcsRes.text();
    assert.ok(guestIcs.includes('BEGIN:VCALENDAR'));
    assert.ok(guestIcs.includes('BEGIN:VEVENT'));
    assert.ok(guestIcs.includes('END:VCALENDAR'));

    // 7. Canceled/revoked session token returns 404 (not 401).
    const cancelable = await peerService.proposeDinnerCoordination(host.owner, {
      title: 'Revoked Dinner',
      city: 'Shanghai',
      candidateWindows: [{ start: '2026-12-22T10:00:00Z', end: '2026-12-22T13:00:00Z' }],
      guestLabels: ['Canceled Guest'],
    });
    const canceledToken = cancelable.guestInvites[0]!.guestToken;
    await peerService.cancelCoordinationSession(host.owner, { sessionId: cancelable.session.id });
    const revokedRes = await fetch(`${g.url}/c/${encodeURIComponent(canceledToken)}`);
    assert.equal(revokedRes.status, 404);
    assert.equal(revokedRes.headers.get('referrer-policy'), 'no-referrer');
  } finally {
    await g?.close();
    await f.close();
  }
});

test('Guest web fallback /c/:token enforces per-IP rate limiting (429 under burst)', async () => {
  const f = await fixture();
  let g: AccountGateway | undefined;

  try {
    const gw = await accountGateway(f, { signup: 'open' });
    g = gw;
    let rateLimited: Response | undefined;
    for (let i = 0; i < 40; i++) {
      const res = await fetch(`${gw.url}/c/${'z'.repeat(43)}`);
      if (res.status === 429) {
        rateLimited = res;
        break;
      }
      assert.equal(res.status, 404);
    }
    assert.ok(rateLimited, 'Expected 429 Too Many Requests under burst on /c/:token');
    assert.ok(rateLimited.headers.get('retry-after'), 'Expected Retry-After header on 429');
    assert.equal(rateLimited.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(rateLimited.headers.get('cache-control'), 'no-store');
    assert.equal(rateLimited.headers.get('x-robots-tag'), 'noindex, nofollow');
  } finally {
    await g?.close();
    await f.close();
  }
});

test('Peer A2A /account portal and /c/:token guest flow work end-to-end under restricted NOBYPASSRLS owner isolation', async () => {
  const f = await fixture();
  const role = 'eigos_portal_rls_' + f.schema.slice(-20);
  let restricted: Database | undefined;
  let g: AccountGateway | undefined;

  try {
    await f.db.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic-only'`);
    await installOwnerIsolation(f.db);
    await f.db.transaction((client) => grantVmRuntime(f.db, role, client));

    const url = new URL(process.env.EIGOS_TEST_DATABASE_URL!);
    url.username = role;
    restricted = new Database(url.href, f.schema, f.db.runtimeId, url.href, true);

    await assertOwnerIsolation(restricted);
    await assertPeerA2AIsolation(restricted);
    await syncAccountGrants(f.db, f.model);
    await syncPeerCoordinationAccountGrants(f.db, f.model);

    const restrictedFixture = { ...f, db: restricted };
    const gw = await accountGateway(restrictedFixture, { signup: 'open' });
    g = gw;

    const host = await createApprovedMember(gw, 'rls-host', 'rls-host@example.test');
    const stranger = await createApprovedMember(gw, 'rls-stranger', 'rls-stranger@example.test');

    // Host sets profile via /account/peer/profile under strict FORCE RLS.
    const profileRes = await gw.form(
      'peer/profile',
      host.cookie,
      new URLSearchParams({
        handle: 'rls_host',
        displayName: 'RLS Host',
        discoverability: 'contacts_only',
      }),
    );
    assert.equal(profileRes.status, 303);
    assert.equal(profileRes.headers.get('location'), '/account?status=peer_profile_saved');

    const peerService = new PeerA2AService(restricted, { publicUrl: gw.config.PUBLIC_URL });
    const created = await restricted.withOwner(host.owner, () =>
      peerService.proposeDinnerCoordination(host.owner, {
        title: 'RLS Dinner',
        city: 'Shanghai',
        candidateWindows: [
          { start: '2026-12-21T10:00:00Z', end: '2026-12-21T14:00:00Z', timeZone: 'Asia/Shanghai' },
        ],
        guestLabels: ['RLS Guest'],
        venueCandidates: [
          {
            id: 'rls-v1',
            name: 'RLS Courtyard',
            city: 'Shanghai',
            district: 'Jingan',
            cuisines: ['Sichuan'],
            estimatedPerPersonMinor: 15_000,
            currency: 'CNY',
          },
        ],
      }),
    );
    const guestToken = created.guestInvites[0]!.guestToken;

    // Guest submits a custom date/start/end/tzOffset free window under strict FORCE RLS!
    const customRespond = await fetch(`${gw.url}/c/${encodeURIComponent(guestToken)}/respond`, {
      method: 'POST',
      headers: { Origin: gw.config.PUBLIC_URL },
      body: new URLSearchParams({
        status: 'responded',
        customDate: '2026-12-21',
        customStartTime: '18:30',
        customEndTime: '21:30',
        tzOffset: '+08:00',
        timeZone: 'Asia/Shanghai',
        preferredCuisines: 'Sichuan',
        areaCity: 'Shanghai',
        areaDistrict: 'Jingan',
      }),
      redirect: 'manual',
    });
    assert.equal(customRespond.status, 303);
    assert.equal(
      customRespond.headers.get('location'),
      `/c/${encodeURIComponent(guestToken)}?status=responded`,
    );

    const viewAfter = await peerService.readGuestCoordinationByToken(guestToken);
    assert.equal(viewAfter.status, 'proposed');
    const digest = viewAfter.proposals[0]!.termsDigest;

    // Guest confirms via POST /c/:token/confirm, host confirms, then both download .ics under strict RLS.
    const confirmRes = await fetch(`${gw.url}/c/${encodeURIComponent(guestToken)}/confirm`, {
      method: 'POST',
      headers: { Origin: gw.config.PUBLIC_URL },
      body: new URLSearchParams({ termsDigest: digest }),
      redirect: 'manual',
    });
    assert.equal(confirmRes.status, 303);
    assert.equal(
      confirmRes.headers.get('location'),
      `/c/${encodeURIComponent(guestToken)}?status=confirmed`,
    );

    await restricted.withOwner(host.owner, () =>
      peerService.confirmCoordinationProposal(host.owner, { sessionId: created.session.id, termsDigest: digest }),
    );

    const hostIcs = await fetch(`${gw.url}/account/peer/coordinations/${created.session.id}/ics`, {
      headers: { Cookie: host.cookie },
    });
    assert.equal(hostIcs.status, 200);
    assert.ok((await hostIcs.text()).includes('BEGIN:VCALENDAR'));

    const guestIcs = await fetch(`${gw.url}/c/${encodeURIComponent(guestToken)}/ics`);
    assert.equal(guestIcs.status, 200);
    assert.ok((await guestIcs.text()).includes('BEGIN:VCALENDAR'));

    // Stranger gets 404 from RLS-isolated /account/peer/coordinations/:id/ics.
    const strangerIcs = await fetch(`${gw.url}/account/peer/coordinations/${created.session.id}/ics`, {
      headers: { Cookie: stranger.cookie },
    });
    assert.equal(strangerIcs.status, 404);
  } finally {
    await g?.close();
    await restricted?.close();
    await f.db.query(`DROP OWNED BY "${role}" CASCADE`).catch(() => {});
    await f.db.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    await f.close();
  }
});
