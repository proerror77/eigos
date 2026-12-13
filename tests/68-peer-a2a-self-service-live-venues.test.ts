import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  PeerA2AService,
  assertPeerA2AIsolation,
  createLiveVenueDiscoveryProvider,
  type VenueCandidate,
  type VenueDiscoveryProvider,
  type VenueDiscoveryQuery,
} from '../packages/capabilities/peer-a2a/index.js';
import { businessGrants, setGrants, syncAccountGrants } from '../packages/runtime/access.js';
import { peerCoordinationAccountResources } from '../packages/ontology/peer-a2a.js';
import { syncPeerCoordinationAccountGrants } from '../packages/solutions/eigos/installation.js';
import { Database } from '../packages/runtime/database.js';
import { assertOwnerIsolation, installOwnerIsolation } from '../packages/runtime/owner-isolation.js';
import { grantVmRuntime } from '../packages/solutions/eigos/vm-role.js';
import { accountGateway, type AccountGateway } from './account-harness.js';
import { fixture } from './fixture.js';

const MOCK_AMAP_KEY = 'synthetic-peer-a2a-amap-key-012345';

const extractCookie = (response: Response, name: string) =>
  response.headers
    .getSetCookie()
    .find((entry) => entry.startsWith(`${name}=`))
    ?.split(';')[0] ?? '';

const extractCookieHeader = (response: Response, name: string) =>
  response.headers.getSetCookie().find((entry) => entry.startsWith(`${name}=`)) ?? '';

async function createBetaAmapConnectionFile(dir: string, key = MOCK_AMAP_KEY): Promise<string> {
  const keyFile = join(dir, 'amap.key');
  const configFile = join(dir, 'beta-amap.json');
  await writeFile(keyFile, key, { mode: 0o600 });
  await writeFile(
    configFile,
    JSON.stringify({
      active: true,
      expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
      keyFile,
      keySha256: createHash('sha256').update(key).digest('hex'),
    }),
    { mode: 0o600 },
  );
  return configFile;
}

async function createApprovedMember(g: AccountGateway, sub: string, email: string) {
  const login = await g.login(sub, email);
  assert.ok(login.cookie, `Expected session cookie for ${sub}`);
  return { cookie: login.cookie, owner: g.owner(sub) };
}

test('createLiveVenueDiscoveryProvider: Amap POI parsing, allergy & budget filtering, timeout/offline fallback & zero secret leaks', async () => {
  const requestedUrls: URL[] = [];
  const mockAmapFetch: typeof fetch = async (target, init) => {
    const url = new URL(String(target));
    assert.equal(url.origin, 'https://restapi.amap.com');
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'error');
    assert.equal(url.searchParams.get('key'), MOCK_AMAP_KEY);
    assert.equal(url.searchParams.get('output'), 'JSON');
    assert.equal(url.searchParams.get('types'), '050000');
    requestedUrls.push(url);

    if (url.pathname === '/v3/place/around') {
      return Response.json({
        status: '1',
        info: 'OK',
        pois: [
          {
            id: 'B00155A111',
            name: '静安粤味轩',
            type: '餐饮服务;中餐厅;广东菜(粤菜)',
            address: '南京西路1266号',
            location: '121.451234,31.228901',
            pname: '上海市',
            cityname: '上海市',
            adname: '静安区',
            tag: '粤菜,清淡,包间',
            biz_ext: { rating: '4.8', cost: '185.00' },
          },
          {
            id: 'B00155PEANUT',
            name: '老街花生烤鱼馆',
            type: '餐饮服务;中餐厅;川菜',
            address: '愚园路88号',
            location: '121.445,31.221',
            pname: '上海市',
            cityname: '上海市',
            adname: '静安区',
            tag: '花生,烤鱼,辣',
            biz_ext: { rating: '4.9', cost: '140' },
          },
          {
            id: 'B00155SEAFOOD',
            name: '海港生蚝海鲜酒家',
            type: '餐饮服务;中餐厅;海鲜酒楼',
            address: '淮海中路300号',
            location: '121.468,31.222',
            pname: '上海市',
            cityname: '上海市',
            adname: '黄浦区',
            tag: '海鲜,生蚝',
            biz_ext: { rating: '4.7', cost: '170' },
          },
          {
            id: 'B00155PRICY',
            name: '云端私房黑珍珠',
            type: '餐饮服务;中餐厅;广东菜(粤菜)',
            address: '中山东一路1号',
            location: '121.49,31.238',
            pname: '上海市',
            cityname: '上海市',
            adname: '黄浦区',
            tag: '粤菜',
            biz_ext: { rating: '5.0', cost: '680' },
          },
          {
            id: 'B00155B222',
            name: '安福路时令小馆',
            type: '餐饮服务;中餐厅;本帮菜',
            address: [], // Amap frequently returns [] for missing string fields!
            location: '121.439,31.215',
            pname: '上海市',
            cityname: '上海市',
            adname: '徐汇区',
            tag: [],
            biz_ext: { rating: [], cost: [] },
          },
        ],
      });
    }

    assert.fail(`Unexpected Amap endpoint: ${url.pathname}`);
  };

  // 1. Live Amap around-search parses real POIs, handles Amap [] empty fields, excludes allergens & over-budget venues.
  const provider = createLiveVenueDiscoveryProvider({
    apiKey: MOCK_AMAP_KEY,
    fetcher: mockAmapFetch,
    timeoutMs: 3_000,
  });

  const liveResult = await provider.discoverVenuesWithMeta({
    city: 'Shanghai',
    district: 'Jingan',
    centerLat: 31.22,
    centerLng: 121.45,
    preferredCuisines: ['Cantonese'],
    hardExclusions: ['peanuts', 'seafood'],
    maxBudgetMinor: 22_000,
    currency: 'CNY',
    limit: 12,
  });

  assert.equal(liveResult.source, 'amap');
  assert.equal(requestedUrls.length, 1);
  assert.equal(requestedUrls[0]!.pathname, '/v3/place/around');
  assert.equal(requestedUrls[0]!.searchParams.get('location'), '121.450000,31.220000');
  assert.equal(liveResult.venues.length, 2);

  const names = liveResult.venues.map((v) => v.name);
  assert.deepEqual(names, ['静安粤味轩', '安福路时令小馆']);
  assert.equal(liveResult.venues[0]!.provider, 'Amap');
  assert.equal(liveResult.venues[0]!.estimatedPerPersonMinor, 18_500);
  assert.equal(liveResult.venues[0]!.rating, 4.8);
  assert.equal(liveResult.venues[0]!.bookingUrl, 'https://ditu.amap.com/place/B00155A111');
  assert.equal(liveResult.venues[0]!.district, '静安区');
  assert.equal(liveResult.venues[1]!.address, undefined);
  assert.equal(liveResult.venues[1]!.bookingUrl, 'https://ditu.amap.com/place/B00155B222');

  // 2. Key-echo rejection & zero secret leakage: upstream echoing the key is rejected cleanly.
  const leakyProvider = createLiveVenueDiscoveryProvider({
    apiKey: MOCK_AMAP_KEY,
    fetcher: async () =>
      Response.json({
        status: '1',
        pois: [
          {
            id: 'B0LEAK01',
            name: `Echo ${MOCK_AMAP_KEY} Bistro`,
            cityname: 'Shanghai',
            location: '121.45,31.22',
          },
        ],
      }),
    fallbackMode: 'curated',
  });
  const leakyResult = await leakyProvider.discoverVenuesWithMeta({
    city: 'Shanghai',
    preferredCuisines: ['Cantonese'],
    hardExclusions: ['peanuts'],
    maxBudgetMinor: 20_000,
    currency: 'CNY',
  });
  assert.equal(leakyResult.source, 'curated_fallback');
  assert.equal(leakyResult.reason, 'amap_offline_or_timeout');
  assert.ok(!JSON.stringify(leakyResult).includes(MOCK_AMAP_KEY), 'API key must never leak into fallback venues');

  // 3. Timeout / offline fallback: stalled or rejected fetch never crashes and degrades gracefully.
  const slowProvider = createLiveVenueDiscoveryProvider({
    apiKey: MOCK_AMAP_KEY,
    timeoutMs: 250,
    fetcher: (_target, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      }),
  });
  const timedOut = await slowProvider.discoverVenuesWithMeta({
    city: 'Shanghai',
    district: 'Xuhui',
    centerLat: 31.2,
    centerLng: 121.44,
    preferredCuisines: ['Cantonese'],
    hardExclusions: ['seafood', 'spicy'],
    maxBudgetMinor: 18_000,
    currency: 'CNY',
  });
  assert.equal(timedOut.source, 'curated_fallback');
  assert.equal(timedOut.reason, 'amap_offline_or_timeout');
  assert.ok(timedOut.venues.length >= 2);
  for (const venue of timedOut.venues) {
    assert.equal(venue.provider, 'curated_fallback');
    assert.ok(venue.estimatedPerPersonMinor <= 18_000);
    assert.ok(!venue.allergens?.includes('seafood'));
    assert.ok(!venue.allergens?.includes('spicy'));
    assert.match(venue.bookingUrl ?? '', /^https:\/\/ditu\.amap\.com\/search\?/);
  }

  // 4. Empty fallback mode returns clear empty-with-reason when Amap is unconfigured.
  const unconfiguredEmpty = createLiveVenueDiscoveryProvider({ fallbackMode: 'empty' });
  const emptyRes = await unconfiguredEmpty.discoverVenuesWithMeta({
    city: 'Shanghai',
    preferredCuisines: [],
    hardExclusions: [],
    currency: 'CNY',
  });
  assert.deepEqual(emptyRes, { venues: [], source: 'empty', reason: 'amap_unconfigured' });
});

test('PeerA2AService.computeProposals auto-discovers venues around multi-party midpoint when venueCandidates omitted, preserving explicit override', async () => {
  const f = await fixture();
  const observedQueries: VenueDiscoveryQuery[] = [];
  const discoveredVenues: VenueCandidate[] = [
    {
      id: 'amap:B0MID001',
      name: 'Midpoint Cantonese House',
      city: 'Shanghai',
      district: 'Jingan',
      address: '100 Huashan Rd',
      cuisines: ['Cantonese', '粤菜'],
      allergens: [],
      tags: ['cantonese'],
      estimatedPerPersonMinor: 17_500,
      currency: 'CNY',
      rating: 4.8,
      lat: 31.21,
      lng: 121.44,
      provider: 'Amap',
      bookingUrl: 'https://ditu.amap.com/place/B0MID001',
    },
    {
      id: 'amap:B0MID002',
      name: 'Midpoint Garden Bistro',
      city: 'Shanghai',
      district: 'Xuhui',
      address: '200 Fuxing Rd',
      cuisines: ['Bistro'],
      allergens: [],
      tags: ['bistro'],
      estimatedPerPersonMinor: 15_000,
      currency: 'CNY',
      rating: 4.6,
      lat: 31.205,
      lng: 121.445,
      provider: 'Amap',
      bookingUrl: 'https://ditu.amap.com/place/B0MID002',
    },
  ];
  const spyDiscovery: VenueDiscoveryProvider = {
    async discoverVenues(query) {
      observedQueries.push(query);
      return discoveredVenues;
    },
  };

  try {
    const service = new PeerA2AService(f.db, {
      publicUrl: 'https://eigos.example.test',
      venueDiscovery: spyDiscovery,
      now: () => new Date('2026-12-10T08:00:00Z'),
    });

    const alice = 'mid-alice';
    const bob = 'mid-bob';
    const peerGrants = businessGrants(f.model).filter(
      (g) => g.resource === 'Eigos' || peerCoordinationAccountResources.has(g.resource),
    );
    await setGrants(f.db, alice, peerGrants);
    await setGrants(f.db, bob, peerGrants);
    await service.upsertPeerProfile(alice, {
      handle: 'mid_alice',
      displayName: 'Alice',
      defaultArea: { city: 'Shanghai', district: 'Jingan', lat: 31.23, lng: 121.45 },
      defaultDietaryPrefs: { preferredCuisines: ['Cantonese'], allergies: ['Peanuts'] },
    });
    await service.upsertPeerProfile(bob, {
      handle: 'mid_bob',
      displayName: 'Bob',
      defaultArea: { city: 'Shanghai', district: 'Xuhui', lat: 31.19, lng: 121.43 },
    });
    const inv = await service.createPeerInvite(alice);
    await service.acceptPeerInvite(bob, { code: inv.inviteCode });

    // Create session WITHOUT explicit venueCandidates.
    const created = await service.proposeDinnerCoordination(alice, {
      title: 'Midpoint Discovery Dinner',
      city: 'Shanghai',
      durationMinutes: 120,
      budgetMinorMax: 25_000,
      currency: 'CNY',
      candidateWindows: [
        { start: '2026-12-18T10:30:00Z', end: '2026-12-18T13:30:00Z', timeZone: 'Asia/Shanghai' },
      ],
      peerHandles: ['mid_bob'],
    });
    assert.equal(observedQueries.length, 0);

    // Bob submits his area, dietary preference & tighter budget ceiling (20_000).
    await service.submitCoordinationResponse(bob, {
      sessionId: created.session.id,
      status: 'responded',
      freeWindows: [{ start: '2026-12-18T10:30:00Z', end: '2026-12-18T13:30:00Z', timeZone: 'Asia/Shanghai' }],
      dietaryPrefs: { preferredCuisines: ['Cantonese'], maxBudgetMinor: 20_000 },
      approxArea: { city: 'Shanghai', district: 'Xuhui', lat: 31.19, lng: 121.43 },
    });
    // Auto-compute ran on Bob's response using the midpoint!
    assert.equal(observedQueries.length, 1);

    // Explicit computeProposals() with omitted venueCandidates invokes VenueDiscoveryProvider again.
    const recomputed = await service.computeProposals(alice, { sessionId: created.session.id });
    assert.equal(observedQueries.length, 2);
    const lastQuery = observedQueries[1]!;
    assert.equal(lastQuery.city, 'Shanghai');
    assert.equal(lastQuery.centerLat, 31.21);
    assert.equal(lastQuery.centerLng, 121.44);
    assert.deepEqual(lastQuery.preferredCuisines, ['Cantonese']);
    assert.deepEqual(lastQuery.hardExclusions, ['Peanuts']);
    assert.equal(lastQuery.maxBudgetMinor, 20_000);
    assert.equal(lastQuery.currency, 'CNY');
    assert.equal(lastQuery.limit, 12);

    assert.equal(recomputed.status, 'proposed');
    assert.equal(recomputed.proposals.length, 2);
    assert.equal(recomputed.proposals[0]!.venue.name, 'Midpoint Cantonese House');
    assert.equal(recomputed.proposals[0]!.venue.bookingUrl, 'https://ditu.amap.com/place/B0MID001');
    assert.equal(
      recomputed.proposals[0]!.commuteSummary.midpoint,
      undefined,
      '2-party session must omit shared midpoint to prevent B = 2*midpoint - A coordinate inversion',
    );
    assert.equal(recomputed.proposals[0]!.commuteSummary.participantCount, 2);

    // Backward-compatible explicit caller-supplied venueCandidates bypasses discovery provider.
    const explicitVenue: VenueCandidate = {
      id: 'explicit-1',
      name: 'Caller Supplied Bistro',
      city: 'Shanghai',
      district: 'Huangpu',
      cuisines: ['Cantonese'],
      estimatedPerPersonMinor: 16_000,
      currency: 'CNY',
    };
    const explicitResult = await service.computeProposals(alice, {
      sessionId: created.session.id,
      venueCandidates: [explicitVenue],
    });
    assert.equal(observedQueries.length, 2, 'Explicit venueCandidates must bypass VenueDiscoveryProvider');
    assert.equal(explicitResult.proposals[0]!.venue.name, 'Caller Supplied Bistro');
  } finally {
    await f.close();
  }
});

test('Self-service /account dinner coordination lifecycle: create + sealed /c/:token flash -> guest respond -> live Amap compute -> confirm -> .ics, cancel, CSRF 403 & cross-user isolation', async () => {
  const f = await fixture();
  const tempDir = await mkdtemp(join(tmpdir(), 'eigos-live-venues-'));
  let g: AccountGateway | undefined;
  let amapCallCount = 0;

  try {
    const betaAmapFile = await createBetaAmapConnectionFile(tempDir);
    const liveAmapFetch: typeof fetch = async (target, init) => {
      const url = new URL(String(target));
      assert.equal(url.origin, 'https://restapi.amap.com');
      assert.equal(init?.redirect, 'error');
      assert.equal(url.searchParams.get('key'), MOCK_AMAP_KEY);
      amapCallCount += 1;
      return Response.json({
        status: '1',
        info: 'OK',
        pois: [
          {
            id: 'B0LIVE001',
            name: '新天地粤菜坊',
            type: '餐饮服务;中餐厅;广东菜(粤菜)',
            address: '太仓路181弄',
            location: '121.474,31.219',
            pname: '上海市',
            cityname: '上海市',
            adname: '黄浦区',
            tag: '粤菜,清淡',
            biz_ext: { rating: '4.9', cost: '190' },
          },
          {
            id: 'B0LIVEPEANUT',
            name: '花生酱香锅',
            type: '餐饮服务;中餐厅;川菜',
            address: '南京西路99号',
            location: '121.46,31.22',
            pname: '上海市',
            cityname: '上海市',
            adname: '静安区',
            tag: '花生,辣',
            biz_ext: { rating: '4.8', cost: '120' },
          },
          {
            id: 'B0LIVE002',
            name: '徐汇梧桐餐酒馆',
            type: '餐饮服务;西餐厅;餐酒馆',
            address: '武康路210号',
            location: '121.438,31.206',
            pname: '上海市',
            cityname: '上海市',
            adname: '徐汇区',
            tag: '时令,聚餐',
            biz_ext: { rating: '4.7', cost: '165' },
          },
          {
            id: 'B0LIVE003',
            name: '静安本帮小厨',
            type: '餐饮服务;中餐厅;本帮菜',
            address: '巨鹿路388号',
            location: '121.456,31.221',
            pname: '上海市',
            cityname: '上海市',
            adname: '静安区',
            tag: '本帮菜,清淡',
            biz_ext: { rating: '4.6', cost: '150' },
          },
        ],
      });
    };

    const gw = await accountGateway(f, {
      signup: 'open',
      env: { EIGOS_BETA_AMAP_CONNECTION_FILE: betaAmapFile },
      amapFetch: liveAmapFetch,
    });
    g = gw;
    await syncAccountGrants(f.db, f.model);
    await syncPeerCoordinationAccountGrants(f.db, f.model);

    const alice = await createApprovedMember(gw, 'self-alice', 'self-alice@example.test');
    const bob = await createApprovedMember(gw, 'self-bob', 'self-bob@example.test');
    const eve = await createApprovedMember(gw, 'self-eve', 'self-eve@example.test');

    // Register profiles & connect Alice <-> Bob (Eve remains unconnected stranger).
    for (const [member, handle, name] of [
      [alice, 'alice_self', 'Alice Host'],
      [bob, 'bob_self', 'Bob Peer'],
      [eve, 'eve_self', 'Eve Stranger'],
    ] as const) {
      const res = await gw.form(
        'peer/profile',
        member.cookie,
        new URLSearchParams({ handle, displayName: name, discoverability: 'contacts_only' }),
      );
      assert.equal(res.status, 303);
      assert.equal(res.headers.get('location'), '/account?status=peer_profile_saved');
    }

    const invRes = await gw.form('peer/invite', alice.cookie);
    const invFlash = extractCookie(invRes, '__Host-eigos-peer-invite');
    const invHtml = await (
      await fetch(`${gw.url}/account`, { headers: { Cookie: `${alice.cookie}; ${invFlash}` } })
    ).text();
    const inviteCode = invHtml.match(/id="peer-invite-code" readonly value="([A-Za-z0-9_-]{16,})"/)?.[1];
    assert.ok(inviteCode);
    await gw.form('peer/accept-invite', bob.cookie, new URLSearchParams({ code: inviteCode }));

    // 1. /account shows self-service coordination creation form & connected @bob_self checkbox.
    const accountPageRes = await fetch(`${gw.url}/account`, { headers: { Cookie: alice.cookie } });
    assert.equal(accountPageRes.status, 200);
    const csp = accountPageRes.headers.get('content-security-policy') ?? '';
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /form-action 'self'/);
    const accountHtml = await accountPageRes.text();
    assert.match(accountHtml, /action="\/account\/peer\/coordinations"/);
    assert.match(accountHtml, /name="peerHandles" value="bob_self"/);
    assert.doesNotMatch(accountHtml, /\sonclick=/i);

    // 2. CSRF & Auth checks on POST /account/peer/coordinations.
    const unauthCreate = await fetch(`${gw.url}/account/peer/coordinations`, {
      method: 'POST',
      headers: { Origin: gw.config.PUBLIC_URL },
      body: new URLSearchParams({ title: 'No Auth', city: 'Shanghai' }),
      redirect: 'manual',
    });
    assert.equal(unauthCreate.status, 401);

    const badOriginCreate = await gw.form(
      'peer/coordinations',
      alice.cookie,
      new URLSearchParams({
        title: 'Evil Origin',
        city: 'Shanghai',
        slot1Date: '2026-12-20',
        slot1Start: '18:30',
        slot1End: '21:30',
        guestLabels: 'Friend',
      }),
      'https://evil.example',
    );
    assert.equal(badOriginCreate.status, 403);

    // Inviting unconnected @eve_self is rejected with peer_coord_peer_denied.
    const unconnectedRes = await gw.form(
      'peer/coordinations',
      alice.cookie,
      new URLSearchParams({
        title: 'Blocked Stranger',
        city: 'Shanghai',
        slot1Date: '2026-12-20',
        slot1Start: '18:30',
        slot1End: '21:30',
        peerHandles: 'eve_self',
      }),
    );
    assert.equal(unconnectedRes.status, 303);
    assert.equal(unconnectedRes.headers.get('location'), '/account?status=peer_coord_peer_denied');

    // Invalid slot (end before start) rejected cleanly.
    const badSlotRes = await gw.form(
      'peer/coordinations',
      alice.cookie,
      new URLSearchParams({
        title: 'Bad Slot',
        city: 'Shanghai',
        slot1Date: '2026-12-20',
        slot1Start: '21:00',
        slot1End: '18:00',
        guestLabels: 'Ming',
      }),
    );
    assert.equal(badSlotRes.status, 303);
    assert.equal(badSlotRes.headers.get('location'), '/account?status=peer_coord_invalid');

    // 3. Create dinner coordination via POST /account/peer/coordinations with 1 guest (including XSS check).
    const createRes = await gw.form(
      'peer/coordinations',
      alice.cookie,
      new URLSearchParams({
        title: 'Friday Live Venue Dinner',
        city: 'Shanghai',
        slot1Date: '2026-12-20',
        slot1Start: '18:30',
        slot1End: '21:30',
        tzOffset: '+08:00',
        timeZone: 'Asia/Shanghai',
        durationMinutes: '120',
        budgetMin: '100',
        budgetMax: '250',
        currency: 'CNY',
        hostPreferredCuisines: 'Cantonese',
        hostAllergies: 'peanuts',
        hostAreaDistrict: 'Jingan',
        guestLabels: 'Ming <img src=x onerror=alert(1)>',
      }),
    );
    assert.equal(createRes.status, 303);
    assert.equal(createRes.headers.get('location'), '/account?status=peer_coord_created');

    // Verify sealed __Host- flash cookie flags: HttpOnly; Secure; SameSite=Lax; Max-Age=300.
    const coordFlashHeader = extractCookieHeader(createRes, '__Host-eigos-peer-coord');
    assert.ok(coordFlashHeader, 'Expected __Host-eigos-peer-coord sealed flash cookie');
    assert.match(coordFlashHeader, /HttpOnly/i);
    assert.match(coordFlashHeader, /Secure/i);
    assert.match(coordFlashHeader, /SameSite=Lax/i);
    assert.match(coordFlashHeader, /Max-Age=300/i);
    const coordFlashCookie = extractCookie(createRes, '__Host-eigos-peer-coord');

    // First GET /account renders one-time /c/:token URL with HTML-escaped label and clears cookie immediately!
    const flashRenderRes = await fetch(`${gw.url}/account?status=peer_coord_created`, {
      headers: { Cookie: `${alice.cookie}; ${coordFlashCookie}` },
    });
    assert.equal(flashRenderRes.status, 200);
    assert.ok(
      flashRenderRes.headers.getSetCookie().some((c) => c.startsWith('__Host-eigos-peer-coord=;')),
      'Expected GET /account to clear __Host-eigos-peer-coord flash cookie on read',
    );
    const flashHtml = await flashRenderRes.text();
    assert.doesNotMatch(flashHtml, /<img src=x onerror=alert\(1\)>/);
    assert.match(flashHtml, /Ming &#60;img src=x onerror=alert\(1\)&#62;/);

    const guestUrlMatch = flashHtml.match(/id="peer-guest-url-0" readonly value="(https?:\/\/[^"]+\/c\/([A-Za-z0-9_-]{16,}))"/);
    assert.ok(guestUrlMatch?.[2], 'Expected one-time /c/:token guest URL in flash panel');
    const guestToken = guestUrlMatch[2];

    const sessionIdMatch = flashHtml.match(/action="\/account\/peer\/coordinations\/([0-9a-f-]{36})\/compute"/);
    assert.ok(sessionIdMatch?.[1], 'Expected /account/peer/coordinations/:sessionId/compute form on card');
    const sessionId = sessionIdMatch[1];

    // Reloading /account without the flash cookie no longer reveals the plaintext /c/:token URL.
    const reloadHtml = await gw.page(alice.cookie);
    assert.doesNotMatch(reloadHtml, new RegExp(guestToken));

    // 4. Guest submits availability & preferences on POST /c/:token/respond.
    const guestPageRes = await fetch(`${gw.url}/c/${encodeURIComponent(guestToken)}`);
    assert.equal(guestPageRes.status, 200);
    const guestPageHtml = await guestPageRes.text();
    const candValueMatch = guestPageHtml.match(/name="candidateWindow" value="([^"]+)"/);
    assert.ok(candValueMatch?.[1], 'Expected candidateWindow checkbox on /c/:token');

    const guestRespond = await fetch(`${gw.url}/c/${encodeURIComponent(guestToken)}/respond`, {
      method: 'POST',
      headers: { Origin: gw.config.PUBLIC_URL },
      body: new URLSearchParams({
        status: 'responded',
        candidateWindow: candValueMatch[1],
        preferredCuisines: 'Cantonese',
        allergies: 'peanuts',
        maxBudget: '220',
        areaCity: 'Shanghai',
        areaDistrict: 'Xuhui',
      }),
      redirect: 'manual',
    });
    assert.equal(guestRespond.status, 303);
    assert.equal(
      guestRespond.headers.get('location'),
      `/c/${encodeURIComponent(guestToken)}?status=responded`,
    );

    // 5. Organizer triggers POST /account/peer/coordinations/:sessionId/compute (with CSRF & cross-user checks!).
    const badOriginCompute = await gw.form(
      `peer/coordinations/${sessionId}/compute`,
      alice.cookie,
      new URLSearchParams(),
      'https://attacker.example',
    );
    assert.equal(badOriginCompute.status, 403);

    const eveCompute = await gw.form(`peer/coordinations/${sessionId}/compute`, eve.cookie);
    assert.ok(eveCompute.status === 403 || eveCompute.status === 404, `Eve must not compute Alice session, got ${eveCompute.status}`);

    const prevAmapCalls = amapCallCount;
    const computeRes = await gw.form(`peer/coordinations/${sessionId}/compute`, alice.cookie);
    assert.equal(computeRes.status, 303);
    assert.equal(computeRes.headers.get('location'), '/account?status=peer_coord_computed');
    assert.ok(amapCallCount > prevAmapCalls, 'Expected compute to invoke live Amap venue discovery');

    // Alice's /account now renders Top-3 real Amap venues (excluding peanut restaurant!) with confirm forms.
    const proposedPortalHtml = await gw.page(alice.cookie);
    assert.match(proposedPortalHtml, /新天地粤菜坊/);
    assert.match(proposedPortalHtml, /徐汇梧桐餐酒馆/);
    assert.match(proposedPortalHtml, /静安本帮小厨/);
    assert.doesNotMatch(proposedPortalHtml, /花生酱香锅/, 'Allergen-violating restaurant must be filtered out');
    assert.match(proposedPortalHtml, /已避开忌口\/过敏原/);
    assert.match(proposedPortalHtml, /https:\/\/ditu\.amap\.com\/place\/B0LIVE001/);

    const confirmFormMatch = proposedPortalHtml.match(
      new RegExp(`action="/account/peer/coordinations/${sessionId}/confirm"[\\s\\S]*?name="termsDigest" value="([a-f0-9]{64})"`),
    );
    assert.ok(confirmFormMatch?.[1], 'Expected termsDigest confirm form on /account');
    const chosenTermsDigest = confirmFormMatch[1];

    // 6. Cross-user & CSRF & tampered-digest checks on POST /account/peer/coordinations/:sessionId/confirm.
    const badOriginConfirm = await gw.form(
      `peer/coordinations/${sessionId}/confirm`,
      alice.cookie,
      new URLSearchParams({ termsDigest: chosenTermsDigest }),
      'https://attacker.example',
    );
    assert.equal(badOriginConfirm.status, 403);

    const eveConfirm = await gw.form(
      `peer/coordinations/${sessionId}/confirm`,
      eve.cookie,
      new URLSearchParams({ termsDigest: chosenTermsDigest }),
    );
    assert.ok(eveConfirm.status === 403 || eveConfirm.status === 404, `Eve must not confirm Alice session, got ${eveConfirm.status}`);

    const badDigestConfirm = await gw.form(
      `peer/coordinations/${sessionId}/confirm`,
      alice.cookie,
      new URLSearchParams({ termsDigest: '0'.repeat(64) }),
    );
    assert.equal(badDigestConfirm.status, 303);
    assert.equal(badDigestConfirm.headers.get('location'), '/account?status=peer_coord_confirm_failed');

    // Guest confirms on /c/:token/confirm, then Organizer Alice confirms on /account -> LOCKED!
    const guestConfirm = await fetch(`${gw.url}/c/${encodeURIComponent(guestToken)}/confirm`, {
      method: 'POST',
      headers: { Origin: gw.config.PUBLIC_URL },
      body: new URLSearchParams({ termsDigest: chosenTermsDigest }),
      redirect: 'manual',
    });
    assert.equal(guestConfirm.status, 303);
    assert.equal(
      guestConfirm.headers.get('location'),
      `/c/${encodeURIComponent(guestToken)}?status=confirmed`,
    );

    const aliceConfirm = await gw.form(
      `peer/coordinations/${sessionId}/confirm`,
      alice.cookie,
      new URLSearchParams({ termsDigest: chosenTermsDigest }),
    );
    assert.equal(aliceConfirm.status, 303);
    assert.equal(aliceConfirm.headers.get('location'), '/account?status=peer_coord_locked');

    // Verify locked portal view & 200 text/calendar .ics download!
    const lockedHtml = await gw.page(alice.cookie);
    assert.match(lockedHtml, /已锁定/);
    assert.match(lockedHtml, new RegExp(`/account/peer/coordinations/${sessionId}/ics`));
    assert.match(lockedHtml, /https:\/\/ditu\.amap\.com\/place\/B0LIVE001/);
    assert.match(lockedHtml, /#didi-connection/);

    const aliceIcs = await fetch(`${gw.url}/account/peer/coordinations/${sessionId}/ics`, {
      headers: { Cookie: alice.cookie },
    });
    assert.equal(aliceIcs.status, 200);
    assert.match(aliceIcs.headers.get('content-type') ?? '', /^text\/calendar; charset=utf-8/i);
    const icsBody = await aliceIcs.text();
    assert.ok(icsBody.includes('BEGIN:VCALENDAR'));
    assert.ok(icsBody.includes('新天地粤菜坊'));

    // Eve sees nothing on /account and gets 403/404 on .ics.
    assert.doesNotMatch(await gw.page(eve.cookie), /Friday Live Venue Dinner/);
    const eveIcs = await fetch(`${gw.url}/account/peer/coordinations/${sessionId}/ics`, {
      headers: { Cookie: eve.cookie },
    });
    assert.ok(eveIcs.status === 403 || eveIcs.status === 404);

    // 7. Cancel flow: create a 2nd session with Bob + Guest; verify only organizer can cancel.
    const secondCreate = await gw.form(
      'peer/coordinations',
      alice.cookie,
      new URLSearchParams({
        title: 'Cancelable Dinner',
        city: 'Shanghai',
        slot1Date: '2026-12-22',
        slot1Start: '19:00',
        slot1End: '21:30',
        peerHandles: 'bob_self',
        guestLabels: 'CancelGuest',
      }),
    );
    assert.equal(secondCreate.status, 303);
    const secondFlash = extractCookie(secondCreate, '__Host-eigos-peer-coord');
    const secondHtml = await (
      await fetch(`${gw.url}/account`, { headers: { Cookie: `${alice.cookie}; ${secondFlash}` } })
    ).text();
    const cancelGuestToken = secondHtml.match(/id="peer-guest-url-0" readonly value="https?:\/\/[^"]+\/c\/([A-Za-z0-9_-]{16,})"/)?.[1];
    assert.ok(cancelGuestToken);
    const cancelSessionId = secondHtml.match(
      /Cancelable Dinner[\s\S]*?action="\/account\/peer\/coordinations\/([0-9a-f-]{36})\/cancel"/,
    )?.[1];
    assert.ok(cancelSessionId);

    // CSRF 403 on cancel.
    const badOriginCancel = await gw.form(
      `peer/coordinations/${cancelSessionId}/cancel`,
      alice.cookie,
      new URLSearchParams(),
      'https://attacker.example',
    );
    assert.equal(badOriginCancel.status, 403);

    // Non-host participant Bob gets 403; stranger Eve gets 404 (or 403).
    const bobCancel = await gw.form(`peer/coordinations/${cancelSessionId}/cancel`, bob.cookie);
    assert.equal(bobCancel.status, 403);
    const eveCancel = await gw.form(`peer/coordinations/${cancelSessionId}/cancel`, eve.cookie);
    assert.ok(eveCancel.status === 403 || eveCancel.status === 404);

    // Organizer Alice cancels cleanly -> guest token immediately returns 404.
    const aliceCancel = await gw.form(`peer/coordinations/${cancelSessionId}/cancel`, alice.cookie);
    assert.equal(aliceCancel.status, 303);
    assert.equal(aliceCancel.headers.get('location'), '/account?status=peer_coord_canceled');

    const canceledGuestPage = await fetch(`${gw.url}/c/${encodeURIComponent(cancelGuestToken)}`);
    assert.equal(canceledGuestPage.status, 404);
  } finally {
    await g?.close();
    await rm(tempDir, { recursive: true, force: true });
    await f.close();
  }
});

test('Self-service /account coordination creation, curated offline fallback & confirmation work under strict NOBYPASSRLS owner isolation', async () => {
  const f = await fixture();
  const role = 'eigos_self_rls_' + f.schema.slice(-20);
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

    // Intentionally leave Amap unconfigured to verify curated fallback works end-to-end under strict FORCE RLS!
    const restrictedFixture = { ...f, db: restricted };
    const gw = await accountGateway(restrictedFixture, { signup: 'open' });
    g = gw;

    const host = await createApprovedMember(gw, 'rls-self-host', 'rls-self-host@example.test');
    const stranger = await createApprovedMember(gw, 'rls-self-stranger', 'rls-self-stranger@example.test');

    // Create coordination via POST /account/peer/coordinations under strict FORCE RLS.
    const createRes = await gw.form(
      'peer/coordinations',
      host.cookie,
      new URLSearchParams({
        title: 'RLS Offline Fallback Dinner',
        city: 'Shanghai',
        slot1Date: '2026-12-23',
        slot1Start: '18:30',
        slot1End: '21:30',
        durationMinutes: '120',
        budgetMax: '200',
        hostPreferredCuisines: 'Cantonese',
        hostAllergies: 'seafood',
        guestLabels: 'RLS Friend',
      }),
    );
    assert.equal(createRes.status, 303);
    assert.equal(createRes.headers.get('location'), '/account?status=peer_coord_created');

    const flashCookie = extractCookie(createRes, '__Host-eigos-peer-coord');
    const flashHtml = await (
      await fetch(`${gw.url}/account`, { headers: { Cookie: `${host.cookie}; ${flashCookie}` } })
    ).text();
    const guestToken = flashHtml.match(/id="peer-guest-url-0" readonly value="https?:\/\/[^"]+\/c\/([A-Za-z0-9_-]{16,})"/)?.[1];
    const sessionId = flashHtml.match(/action="\/account\/peer\/coordinations\/([0-9a-f-]{36})\/compute"/)?.[1];
    assert.ok(guestToken && sessionId);

    // Guest responds -> curated fallback automatically generates Top-3 proposals!
    const guestHtml = await (await fetch(`${gw.url}/c/${encodeURIComponent(guestToken)}`)).text();
    const candWindow = guestHtml.match(/name="candidateWindow" value="([^"]+)"/)?.[1];
    assert.ok(candWindow);
    const resp = await fetch(`${gw.url}/c/${encodeURIComponent(guestToken)}/respond`, {
      method: 'POST',
      headers: { Origin: gw.config.PUBLIC_URL },
      body: new URLSearchParams({
        status: 'responded',
        candidateWindow: candWindow,
        preferredCuisines: 'Cantonese',
      }),
      redirect: 'manual',
    });
    assert.equal(resp.status, 303);

    // Host triggers compute, then both confirm via web UI under strict FORCE RLS!
    const comp = await gw.form(`peer/coordinations/${sessionId}/compute`, host.cookie);
    assert.equal(comp.status, 303);
    assert.equal(comp.headers.get('location'), '/account?status=peer_coord_computed');

    const hostProposedHtml = await gw.page(host.cookie);
    const digest = hostProposedHtml.match(
      new RegExp(`action="/account/peer/coordinations/${sessionId}/confirm"[\\s\\S]*?name="termsDigest" value="([a-f0-9]{64})"`),
    )?.[1];
    assert.ok(digest);

    // Stranger gets 404 on compute/confirm/cancel under strict FORCE RLS.
    assert.equal((await gw.form(`peer/coordinations/${sessionId}/compute`, stranger.cookie)).status, 404);
    assert.equal(
      (await gw.form(`peer/coordinations/${sessionId}/confirm`, stranger.cookie, new URLSearchParams({ termsDigest: digest }))).status,
      404,
    );
    assert.equal((await gw.form(`peer/coordinations/${sessionId}/cancel`, stranger.cookie)).status, 404);

    await fetch(`${gw.url}/c/${encodeURIComponent(guestToken)}/confirm`, {
      method: 'POST',
      headers: { Origin: gw.config.PUBLIC_URL },
      body: new URLSearchParams({ termsDigest: digest }),
      redirect: 'manual',
    });
    const hostConfirm = await gw.form(
      `peer/coordinations/${sessionId}/confirm`,
      host.cookie,
      new URLSearchParams({ termsDigest: digest }),
    );
    assert.equal(hostConfirm.status, 303);
    assert.equal(hostConfirm.headers.get('location'), '/account?status=peer_coord_locked');

    const ics = await fetch(`${gw.url}/account/peer/coordinations/${sessionId}/ics`, {
      headers: { Cookie: host.cookie },
    });
    assert.equal(ics.status, 200);
    assert.match(ics.headers.get('content-type') ?? '', /^text\/calendar; charset=utf-8/i);
    assert.ok((await ics.text()).includes('BEGIN:VCALENDAR'));
  } finally {
    await g?.close();
    await restricted?.close();
    await f.db.query(`DROP OWNED BY "${role}" CASCADE`).catch(() => {});
    await f.db.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    await f.close();
  }
});
