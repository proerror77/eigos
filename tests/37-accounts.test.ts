import assert from 'node:assert/strict';
import { test } from 'node:test';
import { provisionPublicPlaceCatalogue } from '../packages/capabilities/public-places/catalogue.js';
import { readConfig } from '../packages/core/config.js';
import { digest, type Principal } from '../packages/core/identity.js';
import { publicPlacesOntology } from '../packages/ontology/public-places.js';
import { Ontology } from '../packages/ontology/model.js';
import { Access, businessGrants, setGrants, syncAccountGrants, syncAccountGrantsAfterActivation } from '../packages/runtime/access.js';
import { Accounts, accountGroup, emailDigest, initializeAccounts } from '../packages/runtime/accounts.js';
import type { Database } from '../packages/runtime/database.js';
import { Governance } from '../packages/runtime/governance.js';
import { accountCommand } from '../scripts/account-command.js';
import { portalEnv } from './account-env.js';
import { fixture } from './fixture.js';

const grantKey = (grant: { resource: string; permission: string }) => grant.permission + ':' + grant.resource;
const accountGroupGrants = async (db: Database) => new Set((await db.query(
  `SELECT permission||':'||resource AS entry FROM ${db.schema}.resource_grants WHERE subject=$1`, ['group:' + accountGroup])).rows.map(row => row.entry as string));

test('account portal configuration requires secrets and owner isolation for sign-up', () => {
  assert.equal(readConfig(portalEnv).EIGOS_SIGNUP, 'invite');
  assert.throws(() => readConfig({ ...portalEnv, EIGOS_ENFORCE_OWNER_RLS: undefined }), /Self sign-up requires EIGOS_ENFORCE_OWNER_RLS=true/);
  assert.throws(() => readConfig({ ...portalEnv, EIGOS_SIGNUP: 'invite', EIGOS_ENFORCE_OWNER_RLS: 'false' }), /Self sign-up requires/);
  assert.equal(readConfig({ ...portalEnv, EIGOS_SIGNUP: 'closed', EIGOS_ENFORCE_OWNER_RLS: undefined }).EIGOS_SIGNUP, 'closed');
  assert.throws(() => readConfig({ ...portalEnv, EIGOS_PORTAL_SECRET: undefined }), /EIGOS_PORTAL_SECRET and EIGOS_ACCOUNT_LINK_SECRET/);
  assert.throws(() => readConfig({ ...portalEnv, EIGOS_ACCOUNT_LINK_SECRET: portalEnv.EIGOS_PORTAL_SECRET }), /separate portal and account link secrets/);
  assert.throws(() => readConfig({ ...portalEnv, OAUTH_MANAGEMENT_CLIENT_ID: 'm2m' }), /both OAUTH_MANAGEMENT_CLIENT_ID and OAUTH_MANAGEMENT_CLIENT_SECRET/);
  assert.throws(() => readConfig({ ...portalEnv, EIGOS_SIGNUP: 'everyone' }), /EIGOS_SIGNUP/);
  // Boundaries: the secret length floor, the Management client shape, and closed sign-up still needing both secrets.
  assert.throws(() => readConfig({ ...portalEnv, EIGOS_PORTAL_SECRET: 'q'.repeat(31) }), /EIGOS_PORTAL_SECRET/);
  assert.equal(readConfig({ ...portalEnv, EIGOS_PORTAL_SECRET: 'q'.repeat(32) }).EIGOS_PORTAL_SECRET, 'q'.repeat(32));
  assert.throws(() => readConfig({ ...portalEnv, OAUTH_MANAGEMENT_CLIENT_ID: 'm2m:client', OAUTH_MANAGEMENT_CLIENT_SECRET: 'synthetic-management-secret' }), /OAUTH_MANAGEMENT_CLIENT_ID/);
  assert.throws(() => readConfig({ ...portalEnv, OAUTH_MANAGEMENT_CLIENT_SECRET: 'synthetic-management-secret' }), /both OAUTH_MANAGEMENT_CLIENT_ID and OAUTH_MANAGEMENT_CLIENT_SECRET/);
  assert.throws(() => readConfig({ ...portalEnv, EIGOS_SIGNUP: 'closed', EIGOS_ENFORCE_OWNER_RLS: undefined, EIGOS_ACCOUNT_LINK_SECRET: undefined }), /EIGOS_PORTAL_SECRET and EIGOS_ACCOUNT_LINK_SECRET/);
});

test('the Management API domain is a bare lowercase hostname', () => {
  assert.equal(readConfig(portalEnv).OAUTH_MANAGEMENT_DOMAIN, undefined);
  const longest = [63, 63, 63, 61].map(length => 'a'.repeat(length)).join('.');
  assert.equal(longest.length, 253);
  for (const domain of ['dev-abc.us.auth0.com', 'tenant.auth0.com', 'a.b', 'xn--bcher-kva.example', 'a'.repeat(63) + '.example', longest])
    assert.equal(readConfig({ ...portalEnv, OAUTH_MANAGEMENT_DOMAIN: domain }).OAUTH_MANAGEMENT_DOMAIN, domain, domain);
  const tooLong = [63, 63, 63, 62].map(length => 'a'.repeat(length)).join('.');
  for (const domain of ['https://dev-abc.us.auth0.com', 'https://dev-abc.us.auth0.com/', 'dev-abc.us.auth0.com/', 'dev-abc.us.auth0.com/api/v2/',
    'dev-abc.us.auth0.com:443', 'user@dev-abc.us.auth0.com', 'dev-abc.us.auth0.com?x=1', 'dev-abc.us.auth0.com#x', 'Dev-Abc.us.auth0.com',
    ' dev-abc.us.auth0.com', 'dev-abc.us.auth0.com ', 'dev_abc.us.auth0.com', '-abc.auth0.com', 'abc-.auth0.com', 'abc..auth0.com', '.auth0.com',
    'abc.auth0.com.', 'localhost', '', 'a'.repeat(64) + '.example', tooLong])
    assert.throws(() => readConfig({ ...portalEnv, OAUTH_MANAGEMENT_DOMAIN: domain }), /OAUTH_MANAGEMENT_DOMAIN/, JSON.stringify(domain));
});

test('EIGOS_TRUST_PROXY takes a hop count, or a list of proxy presets, addresses and CIDRs, and nothing else', () => {
  assert.equal(readConfig(portalEnv).EIGOS_TRUST_PROXY, undefined);
  for (const value of ['0', '1', '2', 'loopback', 'linklocal', 'uniquelocal', 'loopback,linklocal,uniquelocal', '10.0.0.1', '10.0.0.0/8',
    '192.168.0.0/16, loopback', '10.0.0.1/32', '::1', 'fd00::/8', '2001:db8::/128', '2001:db8::/32,10.1.2.3', '::ffff:10.0.0.0/104'])
    assert.equal(readConfig({ ...portalEnv, EIGOS_TRUST_PROXY: value }).EIGOS_TRUST_PROXY, value, value);
  // Express would take `true` as "trust every hop" or fail at startup on the others. A hop count goes alone, and a /0 trusts everyone.
  for (const value of ['true', 'false', 'yes', 'TRUE', 'Loopback', '', ' ', '-1', '1.5', ' 1', '1,loopback', 'loopback,', ',loopback',
    'loopback,,10.0.0.1', 'example.com', '10.0.0.256', '10.1', '10.0.0.0/', '/8', '10.0.0.0/33', '10.0.0.0/0', '::/0', '::/129', '10.0.0.0/8/8', '10.0.0.0/x'])
    assert.throws(() => readConfig({ ...portalEnv, EIGOS_TRUST_PROXY: value }), /EIGOS_TRUST_PROXY[\s\S]*hop count/, JSON.stringify(value));
});

test('accounts provision by sign-up mode and admit existing operators', async () => {
  const f = await fixture();
  try {
    const open = new Accounts(f.db, 'open');
    const alice = await open.provision('a'.repeat(64), emailDigest(' Alice@Example.test '));
    assert.equal(typeof alice === 'object' && alice.status, 'active');
    assert.equal(typeof alice === 'object' && alice.email_hash, emailDigest('alice@example.test'));
    assert.equal(await new Accounts(f.db, 'invite').provision('b'.repeat(64)), 'invite_required');
    assert.equal(await new Accounts(f.db, 'closed').provision('c'.repeat(64)), 'signup_closed');
    assert.equal(typeof await new Accounts(f.db, 'closed').provision('a'.repeat(64)), 'object');
    await setGrants(f.db, 'd'.repeat(64), [{ resource: 'Eigos', permission: 'view_definition' }]);
    assert.equal(typeof await open.provision('d'.repeat(64)), 'object');
    assert.equal((await open.account('d'.repeat(64)))?.status, 'active');
    assert.equal((await open.find('ALICE@example.test'))?.owner, 'a'.repeat(64));
    assert.equal((await open.find('a'.repeat(64)))?.owner, 'a'.repeat(64));
  } finally { await f.close(); }
});

test('authorization gives a reason, revocation can be undone and suspension removes group grants', async () => {
  const f = await fixture();
  try {
    const accounts = new Accounts(f.db, 'open'), owner = 'e'.repeat(64), now = Math.floor(Date.now() / 1000);
    const grok = (extra: Partial<Principal> = {}): Principal =>
      ({ owner, scopes: ['tasks:read', 'tasks:write'], clientId: 'grok', memberAudience: true, issuedAt: now, ...extra });
    // Open sign-up auto-approves on first MCP OAuth request so clients work immediately without visiting /account.
    assert.deepEqual(await accounts.authorize(grok(), 'grok', []), { kind: 'account' });
    assert.equal((await accounts.account(owner))?.status, 'active');
    assert.ok((await accounts.account(owner))?.approved_at);
    // Kept as text with its microseconds: read as a JS Date it is cut to milliseconds, and an unchanged approval time would still compare as later.
    const first = (await f.db.query<{ at: string }>(`SELECT approved_at::text AS at FROM ${f.db.schema}.accounts WHERE owner=$1`, [owner])).rows[0]!.at;
    assert.deepEqual(await accounts.authorize(grok({ issuedAt: now + 5 }), 'grok', []), { kind: 'account' });
    assert.deepEqual(await accounts.authorize(grok({ issuedAt: now + 5, scopes: ['tasks:read'] }), 'grok', []), { kind: 'denied', reason: 'insufficient_scope' });
    assert.deepEqual(await accounts.authorize(grok({ issuedAt: now + 5, clientId: 'other' }), 'grok', []), { kind: 'denied', reason: 'client_not_allowed' });
    await accounts.revoke(owner);
    assert.deepEqual(await accounts.authorize(grok({ issuedAt: now + 5 }), 'grok', []), { kind: 'denied', reason: 'client_not_authorized' });
    // Minting a persistent agent token while revoked is refused and must not clear OAuth revoked_at.
    assert.equal(await accounts.issueAgentToken(owner), undefined);
    assert.ok((await accounts.account(owner))?.revoked_at);
    assert.deepEqual(await accounts.authorize(grok({ issuedAt: now + 5 }), 'grok', []), { kind: 'denied', reason: 'client_not_authorized' });
    assert.equal(await accounts.approve(owner), true);
    const again = (await accounts.account(owner))!;
    assert.equal(again.revoked_at, null);
    assert.equal((await f.db.query<{ later: boolean }>(`SELECT approved_at > $1::timestamptz AS later FROM ${f.db.schema}.accounts WHERE owner=$2`, [first, owner])).rows[0]!.later, true);
    assert.deepEqual(await accounts.authorize(grok({ issuedAt: now - 3600 }), 'grok', []), { kind: 'denied', reason: 'client_not_authorized' });
    // The grant starts in the second of the latest approval: a token issued in that second counts, one issued the second before does not.
    const approvedSecond = Math.floor(again.approved_at!.getTime() / 1000);
    assert.deepEqual(await accounts.authorize(grok({ issuedAt: approvedSecond }), 'grok', []), { kind: 'account' });
    assert.deepEqual(await accounts.authorize(grok({ issuedAt: approvedSecond - 1 }), 'grok', []), { kind: 'denied', reason: 'client_not_authorized' });
    await setGrants(f.db, 'group:' + accountGroup, [{ resource: 'Eigos', permission: 'view_definition' }]);
    const asAccount = { owner, scopes: ['tasks:read'], memberAccess: true as const };
    const canView = async () => (await Access.load(f.db, asAccount)).allows({ ontology: 'Eigos', permission: 'view_definition', resource: 'Eigos' });
    assert.equal(await canView(), true);
    assert.equal(await accounts.suspend(owner, 'synthetic report'), true);
    assert.equal(await canView(), false);
    assert.deepEqual(await accounts.authorize(grok({ issuedAt: now + 5 }), 'grok', []), { kind: 'denied', reason: 'account_suspended' });
    assert.equal(await accounts.approve(owner), false);
    assert.equal(await accounts.restore(owner), true);
    assert.equal(await canView(), true);
    assert.deepEqual(await new Accounts(f.db, 'closed').authorize(grok({ owner: '0'.repeat(64) }), 'grok', []), { kind: 'denied', reason: 'signup_closed' });
    assert.deepEqual(await new Accounts(f.db, 'invite').authorize(grok({ owner: '1'.repeat(64) }), 'grok', []), { kind: 'denied', reason: 'invite_required' });
    await setGrants(f.db, '2'.repeat(64), [{ resource: 'Eigos', permission: 'view_definition' }]);
    assert.deepEqual(await accounts.authorize({ owner: '2'.repeat(64), scopes: [], clientId: 'existing-client' }, 'grok', ['existing-client']), { kind: 'existing' });
  } finally { await f.close(); }
});

test('initialization renames member accounts and moves member group grants', async () => {
  const f = await fixture();
  try {
    const s = f.db.schema;
    await f.db.query(`ALTER TABLE ${s}.accounts RENAME TO member_accounts`);
    await f.db.query(`INSERT INTO ${s}.member_accounts(owner,approved_at) VALUES($1,now())`, ['f'.repeat(64)]);
    await setGrants(f.db, 'group:eigos-member-queries', [{ resource: 'Eigos', permission: 'view_definition' }]);
    await initializeAccounts(f.db);
    const account = await new Accounts(f.db, 'open').account('f'.repeat(64));
    assert.equal(account?.status, 'active');
    assert.ok(account?.approved_at);
    const subjects = (await f.db.query(`SELECT DISTINCT subject FROM ${s}.resource_grants WHERE subject LIKE 'group:eigos-%'`)).rows.map(r => r.subject);
    assert.deepEqual(subjects, ['group:' + accountGroup]);
  } finally { await f.close(); }
});

test('activation, suspension, lookup and concurrent provisioning follow the stored account', async () => {
  const f = await fixture();
  try {
    const open = new Accounts(f.db, 'open'), invite = new Accounts(f.db, 'invite'), closed = new Accounts(f.db, 'closed');
    const owner = '4'.repeat(64), email = emailDigest('dave@example.test'), session = { owner, email_hash: email };
    await assert.rejects(invite.invite('Dave@example.test', 1), /No pending application/);
    assert.equal(await invite.apply(session, 'other@example.test', 'Look up flights'), false);
    assert.equal(await invite.apply(session, 'Dave@example.test', 'Look up flights'), true);
    assert.deepEqual((await invite.applications()).map(({ owner, email, purpose }) => [owner, email, purpose]),
      [[owner, 'Dave@example.test', 'Look up flights']]);
    const earlier = await invite.invite('Dave@example.test', 1);
    const code = await invite.invite(owner, 1);
    assert.equal(await invite.applicationStatus(session), 'invited');
    assert.equal(await invite.activate(session, earlier), 'invalid');
    assert.equal(await invite.activate({ owner: '6'.repeat(64), email_hash: email }, code), 'invalid');
    assert.equal(await closed.activate(session, code), 'invalid');
    assert.equal(await invite.activate({ owner, email_hash: emailDigest('other@example.test') }, code), 'invalid');
    assert.equal(await invite.activate(session, 'x'.repeat(43)), 'invalid');
    assert.equal(await invite.account(owner), undefined);
    assert.equal(await invite.activate(session, code), 'activated');
    assert.equal((await invite.account(owner))?.email_hash, email);
    assert.deepEqual(await invite.applications(), []);
    await invite.apply({ owner: '6'.repeat(64), email_hash: email }, 'Dave@example.test', 'Use as a separate identity');
    await assert.rejects(invite.invite('Dave@example.test', 1), /Multiple identities match this email/);
    assert.equal(await invite.activate({ owner: '6'.repeat(64), email_hash: email }, code), 'invalid');
    assert.equal(await invite.activate(session, 'x'.repeat(43)), 'activated');
    await setGrants(f.db, '5'.repeat(64), [{ resource: 'Eigos', permission: 'view_definition' }]);
    assert.equal(await invite.activate({ owner: '5'.repeat(64), email_hash: email }, code), 'invalid');
    assert.equal(await invite.account('5'.repeat(64)), undefined);

    const active = (who: string) => f.db.transaction(client => open.active(who, client));
    assert.equal(await active(owner), true, 'activate atomically sets approved_at so the account is immediately active');
    assert.equal(await open.approve(owner), true);
    assert.equal(await active(owner), true);
    await assert.rejects(open.suspend(owner, '   '), /Suspension reason/);
    await assert.rejects(open.suspend(owner, 'x'.repeat(201)), /Suspension reason/);
    assert.equal((await open.account(owner))?.status, 'active');
    // The limit applies to the trimmed reason, so exactly 200 characters is accepted.
    assert.equal(await open.suspend(owner, ' ' + 'y'.repeat(200) + ' '), true);
    assert.equal((await open.account(owner))?.suspended_reason, 'y'.repeat(200));
    assert.equal(await open.restore(owner), true);
    assert.equal(await open.suspend(owner, '  spaced reason  '), true);
    assert.equal(await open.suspend(owner, 'again'), false);
    const suspended = (await open.account(owner))!;
    assert.deepEqual([suspended.status, suspended.suspended_reason, suspended.suspended_at instanceof Date], ['suspended', 'spaced reason', true]);
    assert.equal(await active(owner), false);
    const renamed = await open.provision(owner, emailDigest('dave2@example.test'));
    assert.deepEqual(typeof renamed === 'object' && [renamed.status, renamed.email_hash], ['suspended', emailDigest('dave2@example.test')]);
    assert.equal(await open.restore(owner), true);
    assert.equal(await open.restore(owner), false);
    const restored = (await open.account(owner))!;
    assert.deepEqual([restored.status, restored.suspended_at, restored.suspended_reason], ['active', null, null]);
    assert.equal(await active(owner), true);

    const shared = emailDigest('erin@example.test');
    await open.provision('7'.repeat(64), shared);
    await open.provision('8'.repeat(64), shared);
    assert.equal((await open.find('Erin@Example.test'))?.owner, '8'.repeat(64));
    assert.equal(await open.find('nobody@example.test'), undefined);
    // A first login (with an e-mail) and a first agent request (without one) can race on one new owner, in either order.
    // The later insert must converge on the same row and keep the e-mail hash.
    const [hashFirst, hashLater] = ['9'.repeat(64), 'a'.repeat(64)];
    const { withoutHash, withHash } = await f.db.transaction(async client => {
      await open.provision(hashFirst, shared, client);
      await open.provision(hashLater, undefined, client);
      const withoutHash = open.provision(hashFirst), withHash = open.provision(hashLater, shared);
      withoutHash.catch(() => {}); withHash.catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 150));
      return { withoutHash, withHash };
    });
    for (const [row, who] of [[await withoutHash, hashFirst], [await withHash, hashLater]] as const)
      assert.deepEqual(typeof row === 'object' && [row.owner, row.email_hash], [who, shared]);
  } finally { await f.close(); }
});

test('authorization reports the first failing check and only the account client opens accounts', async () => {
  const f = await fixture();
  try {
    const accounts = new Accounts(f.db, 'open'), owner = 'b'.repeat(64), now = Math.floor(Date.now() / 1000);
    const deny = (reason: string) => ({ kind: 'denied', reason });
    const token = (extra: Partial<Principal> = {}): Principal =>
      ({ owner, scopes: ['tasks:read'], clientId: 'other', memberAudience: true, issuedAt: now - 3600, ...extra });
    // Opening an account needs both the account audience and the account client.
    assert.deepEqual(await accounts.authorize(token(), 'grok', []), deny('client_not_allowed'));
    assert.deepEqual(await accounts.authorize(token({ clientId: 'grok', memberAudience: undefined }), 'grok', []), deny('client_not_allowed'));
    assert.equal(await accounts.account(owner), undefined);
    await accounts.provision(owner);
    // Checks run in order: client, approval (including token age), scope.
    assert.deepEqual(await accounts.authorize(token(), 'grok', []), deny('client_not_allowed'));
    assert.deepEqual(await accounts.authorize(token({ clientId: 'grok' }), 'grok', []), deny('client_not_authorized'));
    await accounts.approve(owner);
    assert.deepEqual(await accounts.authorize(token({ clientId: 'grok', issuedAt: undefined, scopes: ['tasks:read', 'tasks:write'] }), 'grok', []), deny('client_not_authorized'));
    assert.deepEqual(await accounts.authorize(token({ clientId: 'grok', issuedAt: now + 5 }), 'grok', []), deny('insufficient_scope'));
    // Suspension outranks every other check.
    await accounts.suspend(owner, 'synthetic report');
    assert.deepEqual(await accounts.authorize(token(), 'grok', []), deny('account_suspended'));
    assert.deepEqual(await accounts.authorize(token({ clientId: 'grok', issuedAt: now + 5, scopes: ['tasks:read', 'tasks:write'] }), 'grok', []), deny('account_suspended'));
    // An explicitly admitted operator retains the existing client as well.
    await accounts.restore(owner);
    await setGrants(f.db, owner, [{ resource: 'Eigos', permission: 'view_definition' }]);
    assert.deepEqual(await accounts.authorize({ owner, scopes: [], clientId: 'existing-client' }, 'grok', ['existing-client']), { kind: 'existing' });
    // Existing clients need both the client allow-list and operator grants.
    const operator = 'c'.repeat(64);
    assert.deepEqual(await accounts.authorize({ owner: operator, scopes: [], clientId: 'existing-client' }, 'grok', ['existing-client']), deny('client_not_allowed'));
    await setGrants(f.db, operator, [{ resource: 'Eigos', permission: 'manage_definition' }]);
    assert.deepEqual(await accounts.authorize({ owner: operator, scopes: [], clientId: 'unlisted-client' }, 'grok', ['existing-client']), deny('client_not_allowed'));
    assert.deepEqual(await accounts.authorize({ owner: operator, scopes: [] }, 'grok', ['existing-client']), deny('client_not_allowed'));
    assert.deepEqual(await accounts.authorize({ owner: operator, scopes: [], clientId: 'existing-client' }, 'grok', ['existing-client']), { kind: 'existing' });
    assert.deepEqual(await accounts.authorize(token({ owner: operator, clientId: 'grok' }), 'grok', ['existing-client']), deny('insufficient_scope'));
    assert.equal((await accounts.account(operator))?.status, 'active');
    assert.ok((await accounts.account(operator))?.approved_at);
    const closedOperator = 'd'.repeat(64);
    await setGrants(f.db, closedOperator, [{ resource: 'Eigos', permission: 'manage_definition' }]);
    assert.deepEqual(await new Accounts(f.db, 'closed').authorize(token({ owner: closedOperator, clientId: 'grok' }), 'grok', ['existing-client']), deny('client_not_authorized'));
  } finally { await f.close(); }
});

test('memberAccess consumer tokens do not leak operator security_memberships or organization memberships', async () => {
  const f = await fixture();
  try {
    const owner = '9'.repeat(64);
    const accounts = new Accounts(f.db, 'open');
    await accounts.provision(owner, emailDigest('dual-role@example.test'), undefined, { approvedAt: new Date() });
    await setGrants(f.db, 'group:' + accountGroup, [{ resource: 'Eigos', permission: 'view_definition' }]);
    await setGrants(f.db, 'group:ops-admins', [{ resource: 'Eigos', permission: 'manage_definition' }]);
    await f.db.query(
      `INSERT INTO ${f.schema}.security_memberships(subject, kind, name) VALUES($1, 'group', 'ops-admins'), ($1, 'marking', 'secret-compartment')`,
      [owner],
    );
    await f.db.query(
      `INSERT INTO ${f.schema}.organizations(id, display_name, status, created_by) VALUES('org-ops', 'Ops Org', 'active', $1)`,
      [owner],
    );
    await f.db.query(
      `INSERT INTO ${f.schema}.organization_members(organization_id, member_owner, role, added_by) VALUES('org-ops', $1, 'admin', $1)`,
      [owner],
    );

    const operatorAccess = await Access.load(f.db, { owner, scopes: ['ontology:read', 'ontology:write'] });
    assert.equal(operatorAccess.allows({ ontology: 'Eigos', permission: 'manage_definition', resource: 'Eigos' }), true);
    assert.doesNotThrow(() => operatorAccess.requireDataClassification({ sensitivity: 'INTERNAL', compartments: ['secret-compartment'] }));
    assert.equal(operatorAccess.organizationRole('org-ops'), 'admin');
    assert.ok(operatorAccess.readableScopes.includes('org:org-ops'));

    const consumerAccess = await Access.load(f.db, { owner, scopes: ['tasks:read', 'tasks:write'], memberAccess: true });
    assert.equal(consumerAccess.allows({ ontology: 'Eigos', permission: 'manage_definition', resource: 'Eigos' }), false);
    assert.throws(() => consumerAccess.requireDataClassification({ sensitivity: 'INTERNAL', compartments: ['secret-compartment'] }), /markings/);
    assert.equal(consumerAccess.organizations.size, 0);
    assert.equal(consumerAccess.organizationRole('org-ops'), undefined);
    assert.equal(consumerAccess.readableScopes.includes('org:org-ops'), false);
  } finally { await f.close(); }
});

test('upgrading the legacy member schema keeps accounts and invitations, and can run again', async () => {
  const f = await fixture();
  try {
    const s = f.db.schema, owner = '3'.repeat(64);
    // Rebuild the schema as it was before accounts had a status: the old table name and no new columns.
    await f.db.query(`ALTER TABLE ${s}.accounts DROP COLUMN status, DROP COLUMN suspended_at, DROP COLUMN suspended_reason, DROP COLUMN email_hash`);
    await f.db.query(`ALTER TABLE ${s}.accounts RENAME TO member_accounts`);
    await f.db.query(`INSERT INTO ${s}.member_accounts(owner,approved_at) VALUES($1,now())`, [owner]);
    await f.db.query(`INSERT INTO ${s}.member_invitations(code_hash,email_hash,expires_at,redeemed_by)
      VALUES('legacy-code','legacy-email',now()+interval '1 hour',$1)`, [owner]);
    const unredeemedCode = 'a'.repeat(43), recipient = { owner: 'b'.repeat(64), email_hash: emailDigest('legacy@example.test') };
    await f.db.query(`INSERT INTO ${s}.member_invitations(code_hash,email_hash,expires_at)
      VALUES($1,$2,now()+interval '1 hour')`, [digest(unredeemedCode), recipient.email_hash]);
    await initializeAccounts(f.db);
    await initializeAccounts(f.db);
    const account = await new Accounts(f.db, 'open').account(owner);
    assert.deepEqual([account?.status, account?.suspended_at, account?.suspended_reason, account?.email_hash], ['active', null, null, null]);
    assert.ok(account?.approved_at);
    assert.equal(await new Accounts(f.db, 'invite').activate(recipient, unredeemedCode), 'activated');
    assert.equal((await f.db.query(`SELECT to_regclass($1) AS legacy`, [s + '.member_accounts'])).rows[0]?.legacy, null);
    await assert.rejects(f.db.query(`UPDATE ${s}.accounts SET status='deleted' WHERE owner=$1`, [owner]), /accounts_status_check/);
    await assert.rejects(f.db.query(`UPDATE ${s}.accounts SET status=NULL WHERE owner=$1`, [owner]), /not-null constraint/);
    // The redeemed invitation still references the renamed table.
    await assert.rejects(f.db.query(`DELETE FROM ${s}.accounts WHERE owner=$1`, [owner]), /member_invitations/);
    assert.equal((await f.db.query(`SELECT 1 FROM pg_indexes WHERE schemaname=$1 AND indexname='accounts_email'`, [f.schema])).rowCount, 1);
  } finally { await f.close(); }
});

test('account grants cover only the five queries and their result readback', async () => {
  const f = await fixture();
  try {
    await syncAccountGrants(f.db, f.model);
    const rows = (await f.db.query(`SELECT resource,permission FROM ${f.db.schema}.resource_grants WHERE subject=$1`, ['group:' + accountGroup])).rows;
    const names = (permission: string) => rows.filter(r => r.permission === permission).map(r => r.resource.split('/').at(-1)!).sort();
    assert.deepEqual(names('execute_function'), ['findRestaurants', 'readFliggyFlights', 'readFliggyHotels', 'readMapPlace', 'readRestaurantSearch',
      'readServiceSearch', 'readServiceSearchPages', 'readWeather', 'searchFliggyFlights', 'searchFliggyHotels', 'searchMapPlaces']);
    assert.deepEqual(names('apply_action'), ['FindRestaurants', 'SearchFliggyFlights', 'SearchFliggyHotels']);
    assert.deepEqual(names('read_source'), ['Amap', 'Fliggy']);
    assert.deepEqual(names('view_objects'), ['FliggyFlightOffer', 'FliggyFlightSearch', 'FliggyHotelOffer', 'FliggyHotelSearch', 'RestaurantSearchResult', 'RestaurantSourceVenue']);
    assert.deepEqual(names('view_definition'), ['Eigos']);
    assert.equal(rows.length, 23);
  } finally { await f.close(); }
});

test('syncing the account group replaces broad legacy grants and joins a caller transaction', async () => {
  const f = await fixture(undefined, undefined, undefined, undefined, undefined, {}, { sandbox: true });
  try {
    const broad = businessGrants(f.model, true);
    await setGrants(f.db, 'group:' + accountGroup, broad);
    // Inside a caller's transaction the sync is committed or rolled back with it.
    await assert.rejects(f.db.transaction(async client => { await syncAccountGrants(f.db, f.model, client); throw new Error('roll back'); }), /roll back/);
    assert.deepEqual(await accountGroupGrants(f.db), new Set(broad.map(grantKey)));
    await syncAccountGrants(f.db, f.model);
    const fixed = await accountGroupGrants(f.db);
    assert.equal(fixed.size, 23);
    assert(!fixed.has('apply_action:Eigos/action/EstimateRide'));
    assert(!fixed.has('read_source:Eigos/source/Didi'));
  } finally { await f.close(); }
});

test('after an activation only the business Ontology feeds the account group', async () => {
  const f = await fixture();
  try {
    const retired = { resource: 'Eigos/object/Retired', permission: 'view_objects' } as const;
    await setGrants(f.db, 'group:' + accountGroup, [retired]);
    await setGrants(f.db, 'deployment', [{ resource: 'Eigos', permission: 'manage_definition' }, { resource: publicPlacesOntology, permission: 'manage_definition' }]);
    const deployer = await Access.load(f.db, { owner: 'deployment', scopes: [] });
    await new Governance(f.db, f.metadata, f.capabilities).project(deployer, { ontology: 'Eigos', id: 'Alpha', name: 'Alpha' });
    // Activating the public places Ontology, even its current release again, must not replace the business grants of every account.
    const { release } = await provisionPublicPlaceCatalogue(f.db, f.metadata, f.capabilities, deployer, 'Alpha');
    const places = await f.metadata.activate(release, f.capabilities, deployer);
    assert.equal(places.document.id, publicPlacesOntology);
    await syncAccountGrantsAfterActivation(f.db, places);
    assert.deepEqual(await accountGroupGrants(f.db), new Set([grantKey(retired)]));
    // The business Ontology does sync.
    await syncAccountGrantsAfterActivation(f.db, await f.metadata.activate(f.model.release, f.capabilities, deployer));
    assert.equal((await accountGroupGrants(f.db)).size, 23);
  } finally { await f.close(); }
});

test('merging and reactivating a release with a new resource cannot widen account grants', async () => {
  const f = await fixture();
  try {
    const governance = new Governance(f.db, f.metadata, f.capabilities);
    await syncAccountGrants(f.db, f.model);
    const fixed = await accountGroupGrants(f.db);
    const body = structuredClone(f.model.document);
    body.version = 'account-sync';
    body.objectTypes.push({ apiName: 'AccountProbe', displayName: 'Account probe', description: 'Synthetic type for the account group sync',
      primaryKey: 'id', titleProperty: 'id', interfaces: {}, properties: { id: { description: 'Identity', schema: { type: 'string' }, required: true } } });
    const branch = await governance.create(f.publisher, { ontology: 'Eigos', name: 'Account sync', body });
    const prepared = await governance.prepare(f.publisher, { id: branch.id, revision: branch.revision });
    const approved = await governance.review(f.publisher, { id: prepared.id, revision: prepared.revision, release: prepared.release });
    // The runtime role cannot write authorization tables, so a merge must not write resource_grants at all.
    // xmin also exposes a row that was rewritten with the same values.
    const grantRows = async () => (await f.db.query(`SELECT xmin::text AS written_by,subject,resource,permission
      FROM ${f.db.schema}.resource_grants ORDER BY subject,resource,permission`)).rows;
    const before = await grantRows();
    await governance.merge(f.publisher, { id: approved.id, revision: approved.revision, release: approved.release });
    const merged = await f.metadata.active();
    assert.equal(merged.release, prepared.release);
    assert.ok(businessGrants(merged).some(grant => grant.resource === 'Eigos/object/AccountProbe'));
    assert.deepEqual(await grantRows(), before);
    assert.deepEqual(await accountGroupGrants(f.db), fixed);
    // The operator activates the merged release again with the admin role, which is what `npm run ontology:activate <release>` does.
    await syncAccountGrantsAfterActivation(f.db, await f.metadata.activate(merged.release, f.capabilities, f.publisher));
    assert.deepEqual(await accountGroupGrants(f.db), fixed);
  } finally { await f.close(); }
});

test('a published query Action cannot acquire declared effects for Beta accounts', async () => {
  const f = await fixture();
  try {
    const owner = '3'.repeat(64), accounts = new Accounts(f.db, 'open');
    await accounts.provision(owner, emailDigest('beta@example.test'));
    await accounts.approve(owner);
    await syncAccountGrants(f.db, f.model);
    const access = await Access.load(f.db, { owner, scopes: ['tasks:read', 'tasks:write'], memberAccess: true });
    assert.doesNotThrow(() => access.action(f.model, 'FindRestaurants'));
    const body = structuredClone(f.model.document);
    const action = body.actionTypes.find(action => action.apiName === 'FindRestaurants')!;
    action.effects = [{ name: 'SearchNotice', handler: 'SyntheticSearchNotice', payload: { query: { parameter: 'query' } } }];
    assert.throws(() => access.action(new Ontology(body), 'FindRestaurants'), /The shared Beta query Action changed its contract/);
  } finally { await f.close(); }
});

test('operator account commands find accounts by owner or email', async () => {
  const f = await fixture();
  try {
    const owner = '3'.repeat(64), accounts = new Accounts(f.db, 'open');
    await accounts.provision(owner, emailDigest('carol@example.test'));
    assert.equal((await accountCommand(f.db, 'open', ['show', 'Carol@example.test'])).status, 'active');
    assert.equal((await accountCommand(f.db, 'open', ['suspend', owner, 'synthetic', 'report'])).status, 'suspended');
    assert.equal((await accounts.account(owner))?.suspended_reason, 'synthetic report');
    assert.equal((await accountCommand(f.db, 'open', ['restore', owner])).status, 'active');
    await assert.rejects(accountCommand(f.db, 'open', ['show', 'nobody@example.test']), /Account not found/);
    await assert.rejects(accountCommand(f.db, 'open', ['suspend', owner]), /Provide a suspension reason/);
    await assert.rejects(accountCommand(f.db, 'open', ['delete', owner]), /Use account show, suspend or restore/);
  } finally { await f.close(); }
});

test('operator account commands report the stored account and check their arguments', async () => {
  const f = await fixture();
  try {
    const owner = '4'.repeat(64), accounts = new Accounts(f.db, 'open'), run = (...args: string[]) => accountCommand(f.db, 'open', args);
    const iso = (date: Date | null) => date?.toISOString() ?? null;
    await accounts.provision(owner, emailDigest('dana@example.test'));
    await accounts.approve(owner);
    await accounts.revoke(owner);
    const stored = (await accounts.account(owner))!;
    assert.ok(stored.approved_at && stored.revoked_at);
    // Every stored field is reported with dates as ISO strings, and the e-mail hash is left out.
    assert.deepEqual(await run('show', owner), { owner, status: 'active', activatedAt: iso(stored.activated_at), approvedAt: iso(stored.approved_at),
      revokedAt: iso(stored.revoked_at), suspendedAt: null, suspendedReason: null });
    const suspended = await run('suspend', 'Dana@example.test', 'first', 'reason');
    assert.deepEqual([suspended.status, suspended.suspendedReason, suspended.suspendedAt], ['suspended', 'first reason', iso((await accounts.account(owner))!.suspended_at)]);
    // Repeating a command changes nothing: the report shows the stored account, not the request.
    assert.deepEqual(await run('suspend', owner, 'second reason'), suspended);
    const restored = await run('restore', owner);
    assert.deepEqual([restored.status, restored.suspendedAt, restored.suspendedReason], ['active', null, null]);
    assert.deepEqual(await run('restore', 'DANA@example.test'), restored);
    // Arguments are checked before anything changes.
    await assert.rejects(run('suspend', owner, '', '  '), /Provide a suspension reason/);
    await assert.rejects(run('suspend', owner, 'x'.repeat(201)), /Suspension reason must be 1 to 200 characters/);
    assert.equal((await accounts.account(owner))?.status, 'active');
    await assert.rejects(run('suspend', 'nobody@example.test', 'reason'), /Account not found/);
    await assert.rejects(run('restore', 'nobody@example.test'), /Account not found/);
    await assert.rejects(run('show'), /Provide the account owner or e-mail address/);
    await assert.rejects(run(), /Use account show, suspend or restore/);
  } finally { await f.close(); }
});
