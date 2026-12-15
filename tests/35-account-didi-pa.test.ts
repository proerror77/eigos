import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { Worker } from '../apps/worker/worker.js';
import { createCapabilities } from '../packages/capabilities/index.js';
import { didiMcpConsole, didiPAAuthorizeCapability, withDidiPAReads } from '../packages/capabilities/didi/pa-read.js';
import {
  ACCOUNT_PROVIDER_CREDENTIALS_TABLE,
  configuredDidiAccountCredentials,
  DidiAccountCredentials,
  ensureAccountProviderCredentialsTable,
  sealAccountDidiToken,
  unsealAccountDidiToken,
} from '../packages/capabilities/didi/account-credentials.js';
import { didiPAOrderAccountResources, didiPAAccountResources } from '../packages/ontology/didi-pa-access.js';
import { reconcileImmediateRideAction } from '../packages/ontology/didi-immediate-ride.js';
import { didiToolInputs } from '../packages/capabilities/didi/contracts.js';
import { DidiPA } from '../packages/sdk/didi-pa.js';
import { Access, businessGrants, setGrants, syncAccountGrants } from '../packages/runtime/access.js';
import { Accounts, accountActionsGroup, emailDigest } from '../packages/runtime/accounts.js';
import { Database } from '../packages/runtime/database.js';
import { assertOwnerIsolation, installOwnerIsolation } from '../packages/runtime/owner-isolation.js';
import { OntologyAgent } from '../packages/runtime/agent.js';
import { PARequests } from '../packages/runtime/pa.js';
import { accountGateway } from './account-harness.js';
import { internalClassification } from '../packages/ontology/classification.js';
import { privateLocation } from '../packages/ontology/personal-places.js';
import { digest, SourceReadFailure } from '../packages/core/identity.js';
import { Objects } from '../packages/runtime/objects.js';
import { ScheduledActions, ScheduledActionRunner } from '../packages/runtime/scheduled-actions.js';
import { fixture, route } from './fixture.js';

const extraOrderTools = [
  { name: 'taxi_create_order', inputSchema: z.toJSONSchema(z.strictObject({ product_category: z.string(), estimate_trace_id: z.string() }), { io: 'input' }) },
  { name: 'taxi_query_order', inputSchema: z.toJSONSchema(z.strictObject({ order_id: z.string() }), { io: 'input' }) },
  { name: 'taxi_cancel_order', inputSchema: z.toJSONSchema(z.strictObject({ order_id: z.string(), reason: z.string().optional() }), { io: 'input' }) },
  { name: 'taxi_get_driver_location', inputSchema: z.toJSONSchema(z.strictObject({ order_id: z.string() }), { io: 'input' }) },
];

test('EIGOS requests the DiDi MCP token from the user PA, executes quoting and ordering directly, and returns results to the PA', async () => {
  const f = await fixture(), g = await accountGateway(f, { signup: 'invite' });
  const client = new Client({ name: 'private-didi-pa', version: '1' });
  const directory = await mkdtemp(join(tmpdir(), 'eigos-didi-pa-fixture-'));
  const didiToken = 'synthetic-user-didi-mcp-token-order-1234';
  const orderId = 'synthetic-eigos-server-didi-order';
  let sent = 0, checked = 0, readbackAvailable = false;
  const seenKeys: string[] = [];
  const delegatedFetcher: typeof fetch = async (target, init) => {
    const url = new URL(String(target));
    const key = url.searchParams.get('key');
    assert.equal(key, didiToken, 'EIGOS must call DiDi MCP with the PA-delegated token');
    seenKeys.push(key);
    if (init?.method === 'POST') {
      const rpc = JSON.parse(String(init.body));
      if (rpc.method === 'tools/list') {
        const base = Object.entries(didiToolInputs).map(([name, schema]) => ({ name, inputSchema: z.toJSONSchema(schema, { io: 'input' }) }));
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [...base, ...extraOrderTools] } }),
          { headers: { 'content-type': 'application/json' } });
      }
      if (rpc.method === 'tools/call' && rpc.params?.name === 'taxi_create_order') {
        assert.equal(rpc.params.arguments.estimate_trace_id, 'PRIVATE_ORDER_TOKEN');
        sent++;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { structuredContent: { orderId, status: '匹配中' } } }),
          { headers: { 'content-type': 'application/json' } });
      }
      if (rpc.method === 'tools/call' && rpc.params?.name === 'taxi_query_order') {
        assert.equal(rpc.params.arguments.order_id, orderId);
        checked++;
        const result = readbackAvailable
          ? { structuredContent: { orderId, status: '司机已接单' } }
          : { isError: true, content: [{ type: 'text', text: 'temporary readback unavailable' }] };
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }),
          { headers: { 'content-type': 'application/json' } });
      }
    }
    return f.provider.fetcher(target, init);
  };
  const source = withDidiPAReads(
    async () => { throw new SourceReadFailure('The member must use their PA-delegated DiDi token', { unavailable: true }); },
    true,
    { fetcher: delegatedFetcher },
  );
  const worker = new Worker(f.tasks, new OntologyAgent(f.db, f.metadata, f.tasks, createCapabilities(f.db, source), {
    model: 'selected-action', async run() { throw new Error('The selected Action must resume without model selection'); },
  }));
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert(!result.isError, JSON.stringify(result.content));
    return JSON.parse((result.content[0] as { text: string }).text);
  };
  const adapter = { async request<T>(path: string, body?: unknown): Promise<T> {
    const taskId = path.split('/')[1];
    return body ? call('respond_to_task', { taskId, ...body as object }) : call('get_task', { taskId });
  } };
  const pa = new DidiPA({ ontology: adapter, privateDirectory: directory, token: didiToken });
  const finishResponse = async (taskId: string, expected: string) => {
    assert(await worker.runOne('interactive'));
    const pending = await call('get_task', { taskId });
    assert.equal(pending.state, 'input-required', pending.error ?? JSON.stringify(pending.result));
    assert.equal(pending.result.taskId, taskId);
    assert.equal(pending.result.capability, expected);
    return pending.result;
  };
  try {
    f.provider.flags.related = false;
    await syncAccountGrants(f.db, f.model);
    const grants = businessGrants(f.model).filter(grant => didiPAOrderAccountResources.has(grant.resource));
    assert.equal(grants.length, didiPAOrderAccountResources.size);
    const user = 'rides', email = 'rides@example.test', owner = g.owner(user);
    await setGrants(f.db, 'account-actions:' + owner, grants);
    const { cookie } = await g.login(user, email);
    assert(await g.accounts.approveApplication(owner, email));
    const tokenRes = await g.form('agent-token', cookie);
    assert.equal(tokenRes.status, 303);
    const flash = tokenRes.headers.getSetCookie().find(value => value.startsWith('__Host-eigos-account-token='))?.split(';')[0];
    assert(flash);
    const tokenHtml = await (await fetch(g.url + '/account', { headers: { Cookie: `${cookie}; ${flash}` } })).text();
    const token = tokenHtml.match(/id="agent-token" readonly value="(eigos_agent_[A-Za-z0-9_-]{43})"/)?.[1];
    assert(token);
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', g.url),
      { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));
    const actionRequest = {
      action: { interface: { type: 'ImmediateRideBooking', action: 'book', implementation: 'DidiImmediateRide' }, input: route },
      read: { function: 'readDidiImmediateRide', resultParameter: 'ride' },
    };
    const a2a = async (method: string, params: unknown) => {
      const response = await fetch(g.url + '/a2a', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      const json = await response.json();
      assert.equal(response.status, 200);
      assert(!json.error, JSON.stringify(json.error));
      return json.result;
    };
    const message = { messageId: randomUUID(), role: 'ROLE_USER', parts: [{ data: actionRequest }] };
    const { task } = await a2a('SendMessage', { message });
    const auth = await finishResponse(task.id, didiPAAuthorizeCapability);
    const signal = AbortSignal.timeout(20000);
    const noDidi = new DidiPA({ ontology: adapter, privateDirectory: directory });
    assert.deepEqual(await noDidi.answer(task.id, signal),
      { state: 'authorization_required', taskId: task.id, requestId: auth.requestId, authorizationUrl: didiMcpConsole });
    assert.equal(auth.input.authorizationUrl, didiMcpConsole);
    assert.equal(auth.input.purpose, 'order');
    assert.equal((await call('get_task', { taskId: task.id })).result.requestId, auth.requestId);
    // PA supplies the user's DiDi MCP token; EIGOS executes place search & estimate directly (no didi.read round-trips).
    await pa.answer(task.id, signal);
    const approval = await finishResponse(task.id, 'ride.confirm_immediate_order');
    assert.equal(sent, 0);
    assert.deepEqual(f.provider.calls, ['maps_textsearch', 'maps_textsearch', 'taxi_estimate']);
    assert.equal((await f.db.query(`SELECT 1 FROM ${f.schema}.external_operations WHERE task_id=$1`, [task.id])).rowCount, 0);
    const fare = approval.input.fares[0];
    await call('respond_to_task', { taskId: task.id, requestId: approval.requestId,
      response: { decision: 'confirm', quoteDigest: approval.input.quoteDigest, category: fare.category,
        amountMinor: fare.amountMinor, currency: fare.currency, acceptVariableFinalFare: true } });
    // After user confirmation, EIGOS re-quotes, places the order, and queries back directly (no didi.place_order round-trip).
    assert(await worker.runOne('interactive'));
    const done = await call('get_task', { taskId: task.id });
    assert.equal(done.state, 'completed', done.error ?? JSON.stringify(done.result));
    assert.equal(done.result.state, 'submitted');
    assert.equal(done.result.sourceTaskId, task.id);
    assert.equal(done.result.order.orderId, orderId);
    assert.equal(done.result.order.evidence, 'live');
    assert.equal(done.result.order.independentRead, false);
    assert.equal(JSON.stringify(done).includes(didiToken), false, 'raw DiDi token must never leak into task results');
    assert.equal((await a2a('SendMessage', { message })).task.id, task.id);
    assert.equal((await a2a('GetTask', { id: task.id })).artifacts[0].parts[0].data.order.orderId, orderId);
    assert.equal(await worker.runOne('interactive'), false);
    assert.deepEqual([sent, checked], [1, 1]);
    assert(seenKeys.length > 0);
    // Reconcile the submitted order interactively via the same PA-delegated DiDi token.
    const recovery = await call('apply_ontology_action', { requestId: 'reconcile-original',
      action: reconcileImmediateRideAction, input: { originalTaskId: task.id },
    });
    const reconcileAuth = await finishResponse(recovery.id, didiPAAuthorizeCapability);
    assert.equal(reconcileAuth.input.purpose, 'read');
    readbackAvailable = true;
    await pa.answer(recovery.id, signal);
    assert(await worker.runOne('interactive'));
    const verified = await call('get_task', { taskId: recovery.id });
    assert.equal(verified.state, 'completed', verified.error ?? JSON.stringify(verified.result));
    const ride = { type: 'DidiImmediateRide', id: done.result.id };
    assert.equal(verified.result.id, ride.id);
    const [reconciledRide] = (await call('query_ontology', { query: { type: ride.type } })).items;
    assert.deepEqual(reconciledRide.ref, ride);
    assert.equal(reconciledRide.properties.state, 'ordered');
    assert.equal(JSON.stringify(reconciledRide).includes(didiToken), false);
    const [original] = (await call('query_ontology', {
      query: { type: 'DidiRideOrder', from: { object: ride, link: 'order' } },
    })).items;
    assert.equal(original.properties.orderId, orderId);
    assert.equal(original.properties.independentRead, true);
    assert.equal(original.properties.evidence, 'live');
    assert.equal(JSON.stringify(original).includes(didiToken), false);
    assert.deepEqual([sent, checked], [1, 2]);
    const recorded = await f.db.query(`SELECT state, result FROM ${f.schema}.external_operations WHERE task_id=$1`, [task.id]);
    assert.equal(recorded.rows.length, 1);
    assert.equal(recorded.rows[0]!.state, 'confirmed');
    assert.equal(JSON.stringify(recorded.rows[0]!.result).includes(didiToken), false);
  } finally {
    await client.close(); await g.close(); await f.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('EIGOS requests the DiDi MCP token from the invited PA, runs the fare quote directly, and returns estimates', async () => {
  const f = await fixture(), g = await accountGateway(f, { signup: 'invite' });
  const client = new Client({ name: 'invited-pa', version: '1' });
  const didiToken = 'synthetic-user-didi-mcp-token-quote-5678';
  const seenKeys: string[] = [];
  const delegatedFetcher: typeof fetch = async (target, init) => {
    const key = new URL(String(target)).searchParams.get('key');
    assert.equal(key, didiToken);
    seenKeys.push(key);
    return f.provider.fetcher(target, init);
  };
  const source = withDidiPAReads(
    async () => { throw new SourceReadFailure('EIGOS has no individual provider binding', { unavailable: true }); },
    false,
    { fetcher: delegatedFetcher },
  );
  const worker = new Worker(f.tasks, new OntologyAgent(f.db, f.metadata, f.tasks, createCapabilities(f.db, source, {}), {
    model: 'selected-action',
    async run() { throw new Error('The selected Action should not need model selection'); },
  }));
  async function call(name: string, args = {}) {
    const value = await client.callTool({ name, arguments: args });
    assert(!value.isError, JSON.stringify(value.content));
    return JSON.parse((value.content[0] as { text: string }).text);
  }
  try {
    f.provider.flags.related = false;
    await syncAccountGrants(f.db, f.model);
    await setGrants(f.db, 'group:' + accountActionsGroup, businessGrants(f.model).filter(grant => didiPAAccountResources.has(grant.resource)));
    await syncAccountGrants(f.db, f.model);
    const email = 'pa-ride@example.test', owner = g.owner('pa-ride');
    const { cookie } = await g.login('pa-ride', email);
    assert.equal((await g.form('activate', cookie, new URLSearchParams({ code: await g.accounts.invite(email, 1) }))).headers.get('location'), '/account');
    await g.form('approve', cookie);
    const token = await g.token('pa-ride', { issuedAt: Math.ceil(Date.now() / 1000) });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', g.url), { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));
    const catalogue = await call('describe_ontology');
    assert(!(catalogue.catalogue.action ?? []).some((name: string) => ['BookDidiImmediateRide', 'BookDidiRideWithEndpoints'].includes(name)));
    const search = await call('describe_ontology', { query: 'EstimateRide' });
    assert(search.resources.some((x: { apiName: string }) => x.apiName === 'EstimateRide'));
    const targeted = await call('describe_ontology', { names: ['EstimateRide', 'BookDidiImmediateRide'] });
    assert.deepEqual(targeted.resources.map((x: { apiName: string }) => x.apiName), ['EstimateRide']);
    const quote = await call('describe_capability', { id: 'mobility.ride.quote' });
    assert.equal(quote.access, 'permitted');
    assert.equal(quote.supplierAvailability, 'unverified');
    assert.equal(quote.recipes.length, 1);
    const [recipe] = quote.recipes;
    assert.deepEqual(recipe.action.interface, { type: 'RideInquiry', action: 'estimate', implementation: 'RideRequest' });
    assert.deepEqual(recipe.read, { function: 'readRideEstimates', resultParameter: 'request' });
    const args = { requestId: randomUUID(), action: { ...recipe.action, input: route }, read: recipe.read };
    const submitted = await call('complete_with_action', args);
    assert.equal(submitted.state, 'submitted');
    assert.equal((await call('complete_with_action', args)).id, submitted.id);
    assert(await worker.runOne('interactive'));
    const pending = await call('get_task', { taskId: submitted.id });
    assert.equal(pending.id, submitted.id);
    assert.equal(pending.state, 'input-required', JSON.stringify(pending));
    assert.equal(pending.result.capability, didiPAAuthorizeCapability);
    assert.equal(pending.result.taskId, submitted.id);
    assert.equal(pending.result.input.purpose, 'read');
    assert.equal(pending.result.input.authorizationUrl, didiMcpConsole);
    assert.equal(f.provider.calls.length, 0, 'DiDi MCP must not be called before PA supplies the token');
    const requestId = pending.result.requestId;
    const response = { status: 'token_provided', token: didiToken };
    const handoff = { taskId: submitted.id, requestId, response };
    await assert.rejects(new PARequests(f.tasks).respond({
      owner, clientId: 'another-pa-client', memberAccess: true, scopes: ['tasks:read', 'tasks:write'],
    }, submitted.id, { requestId, response }), /belongs to the original client/);
    const malformed = await client.callTool({ name: 'respond_to_task', arguments: {
      taskId: submitted.id, requestId, response: { status: 'token_provided', token: 'bad' },
    } });
    assert(malformed.isError);
    await call('respond_to_task', handoff);
    await call('respond_to_task', handoff);
    assert(await worker.runOne('interactive'));
    const complete = await call('get_task', { taskId: submitted.id });
    assert.equal(complete.id, submitted.id);
    assert.equal(complete.state, 'completed', JSON.stringify(complete));
    assert.deepEqual(complete.result.evidence, ['live_readonly']);
    assert.equal(complete.result.accepted, true);
    assert.equal(complete.result.estimates.length, 2);
    assert.equal(JSON.stringify(complete).includes(didiToken), false, 'raw DiDi token must never leak into estimate results');
    assert.deepEqual(f.provider.calls, ['maps_textsearch', 'maps_textsearch', 'taxi_estimate']);
    assert(seenKeys.length > 0);
    assert.equal(f.provider.flags.orderCreates, 0);
    assert.equal((await f.db.query('SELECT 1 FROM ' + f.schema + '.external_operations')).rowCount, 0);
    assert.equal((await f.db.query('SELECT 1 FROM ' + f.schema + '.pa_requests WHERE response IS NOT NULL')).rowCount, 1);
    // Declining token authorization fails the task cleanly without calling DiDi MCP.
    const declinedTask = await call('complete_with_action', { ...args, requestId: randomUUID() });
    assert(await worker.runOne('interactive'));
    const declinedAuth = await call('get_task', { taskId: declinedTask.id });
    assert.equal(declinedAuth.state, 'input-required');
    assert.equal(declinedAuth.result.capability, didiPAAuthorizeCapability);
    await call('respond_to_task', { taskId: declinedTask.id, requestId: declinedAuth.result.requestId, response: { status: 'declined' } });
    assert(await worker.runOne('interactive'));
    const failed = await call('get_task', { taskId: declinedTask.id });
    assert.equal(failed.state, 'failed');
    assert.deepEqual(f.provider.calls, ['maps_textsearch', 'maps_textsearch', 'taxi_estimate']);
  } finally {
    await client.close();
    await g.close();
    await f.close();
  }
});


test('the read-only pilot follows a privately routed original order across two tasks and records expiry', async () => {
  const f = await fixture(), g = await accountGateway(f, { signup: 'invite' });
  const client = new Client({ name: 'pilot-order-follow-up', version: '1' });
  const owner = g.owner('pa-watch'), email = 'pa-watch@example.test';
  const sourceOrderId = 'synthetic-original-order', bindingId = f.provider.source.bindingId;
  const ride = { type: 'DidiImmediateRide', id: digest([owner, sourceOrderId]) };
  const order = { type: 'DidiRideOrder', id: digest([bindingId, sourceOrderId]) };
  const authority = digest(bindingId);
  const statusReads: string[] = [];
  f.provider.source.orders!.observe = async orderId => {
    statusReads.push(orderId);
    assert.equal(orderId, sourceOrderId);
    return { orderId, statusCode: 1, observedAt: new Date().toISOString(),
      contentDigest: digest([orderId, 1]), driver: null, distanceKm: 1.5, etaMinutes: 3 };
  };
  const source = withDidiPAReads(async (requestOwner, original) => {
    assert.equal(requestOwner, owner);
    assert.deepEqual(original, { bindingId, orderId: sourceOrderId, readOnly: true });
    return f.provider.source;
  });
  const capabilities = createCapabilities(f.db, source, {});
  const worker = new Worker(f.tasks, new OntologyAgent(f.db, f.metadata, f.tasks, capabilities, {
    model: 'selected-action',
    async run() { throw new Error('The selected Action should not need model selection'); },
  }), new ScheduledActions(f.db, f.metadata, capabilities.scheduledTerminals),
  new ScheduledActionRunner(f.db, f.metadata, f.tasks, capabilities.actions));
  async function call(name: string, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert(!result.isError, JSON.stringify(result.content));
    return JSON.parse((result.content[0] as { text: string }).text);
  }
  try {
    await syncAccountGrants(f.db, f.model);
    const grants = businessGrants(f.model).filter(grant => didiPAAccountResources.has(grant.resource));
    assert.equal(grants.length, didiPAAccountResources.size);
    await setGrants(f.db, 'group:' + accountActionsGroup, grants);
    const { cookie } = await g.login('pa-watch', email);
    assert.equal((await g.form('activate', cookie, new URLSearchParams({ code: await g.accounts.invite(email, 1) })))
      .headers.get('location'), '/account');
    await g.form('approve', cookie);

    // Seed a verified mock original order under the pilot owner. The pilot
    // itself never receives booking or private ride object permissions.
    await setGrants(f.db, owner, businessGrants(f.model));
    const setup = new Objects(f.db, f.model, await Access.load(f.db, { owner, scopes: [] }));
    const original = await f.tasks.submit({ owner, scopes: ['tasks:read', 'tasks:write'] },
      { requestId: randomUUID(), message: '合成原订单回执' });
    await f.db.query(`UPDATE ${f.schema}.tasks SET state='completed',result=$2 WHERE id=$1`, [original.id, { order }]);
    const endpoint = { name: '合成地点', address: '合成路8号', city: '上海市' };
    await setup.create(ride, { id: ride.id, name: 'Synthetic immediate ride', sourceTaskId: original.id,
      state: 'ordered', pickup: endpoint, destination: endpoint, selectedFare: null, updatedEstimateMinor: null,
      sourceAuthority: authority, locationClassification: privateLocation });
    await setup.create(order, { id: order.id, name: 'Synthetic original order', orderId: sourceOrderId,
      status: 'created', state: 'reported', independentRead: true, evidence: 'synthetic', observedAt: new Date().toISOString(),
      contentDigest: digest(sourceOrderId), bindingId, sourceAuthority: authority,
      commitmentState: 'confirmed', termsDigest: digest(sourceOrderId), receipts: [],
      originName: '合成起点', destinationName: '合成终点', city: '上海市' });
    await setup.link({ type: 'ImmediateDidiOrder', from: ride, to: order });
    await setGrants(f.db, owner, []);

    const token = await g.token('pa-watch', { issuedAt: Math.ceil(Date.now() / 1000) });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', g.url),
      { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));
    const access = await Access.load(f.db, { owner, memberAccess: true, scopes: ['tasks:read', 'tasks:write'] });
    const graph = new Objects(f.db, f.model, access);
    assert(!access.canRead(f.model, 'DidiImmediateRide'));
    const orderRead = await access.measureEgress(() => capabilities.functions.invoke(f.model, 'readDidiRideOrder', { order },
      { principal: access.principal, objects: graph, signal: AbortSignal.timeout(5000) }), internalClassification);
    assert.equal((orderRead.result as { orderId: string }).orderId, sourceOrderId);
    assert(!JSON.stringify(orderRead.result).includes(endpoint.address));
    const started = await call('apply_ontology_action', { requestId: randomUUID(), action: 'StartDidiRideWatch',
      input: { order, expiresAt: new Date(Date.now() + 120_000).toISOString() } });
    assert.notEqual(started.id, original.id);
    assert(await worker.runOne('interactive'));
    const watched = await call('get_task', { taskId: started.id });
    assert.equal(watched.state, 'completed', JSON.stringify(watched));
    const watch = { type: watched.result.type, id: watched.result.id };
    assert.deepEqual((await graph.follow(order, 'watches')).map(row => row.ref), [watch]);
    assert(await worker.runOne('scheduled'));
    assert.deepEqual(statusReads, [sourceOrderId]);
    assert.equal((await graph.read(watch)).properties.state, 'driver_assigned');
    const [scheduled] = (await f.db.query(`SELECT task_id,body FROM ${f.schema}.scheduled_actions WHERE id=$1 AND owner=$2`,
      [watch.id, owner])).rows;
    assert(scheduled);
    assert.notEqual(scheduled.task_id, started.id);
    assert.equal(scheduled.body.memberAccess, true);
    await f.db.query(`UPDATE ${f.schema}.scheduled_actions SET deadline=now()-interval '1 second' WHERE id=$1 AND owner=$2`,
      [watch.id, owner]);
    await worker.runOne('scheduled');
    assert.equal((await graph.read(watch)).properties.state, 'expired');
    assert.deepEqual((await graph.follow(watch, 'stateLogs')).map(log => log.properties.newState),
      ['watching', 'driver_assigned', 'expired']);
    assert.deepEqual(statusReads, [sourceOrderId]);
    assert.equal(f.provider.flags.orderCreates, 0);
  } finally {
    await client.close();
    await g.close();
    await f.close();
  }
});

async function verifyBoundDidiAccount(role: 'member' | 'operator') {
  const secret = 's'.repeat(32);
  const sampleToken = 'didi-account-bound-secret-key-9876';
  const sealed = sealAccountDidiToken(secret, 'owner-a', sampleToken);
  assert.equal(sealed.keyHint, '••••9876');
  assert.equal(sealed.sealed.includes(sampleToken), false);
  assert.equal(unsealAccountDidiToken(secret, 'owner-a', sealed.sealed, sealed.keySha256), sampleToken);
  assert.equal(unsealAccountDidiToken(secret, 'owner-b', sealed.sealed, sealed.keySha256), undefined, 'AAD binds ciphertext to owner');
  assert.equal(unsealAccountDidiToken('t'.repeat(32), 'owner-a', sealed.sealed, sealed.keySha256), undefined);

  const f = await fixture(), g = await accountGateway(f, { signup: 'invite' });
  const client = new Client({ name: 'grok-bound-didi', version: '1' });
  const credentials = new DidiAccountCredentials(f.db, g.config.EIGOS_PORTAL_SECRET!);
  const didiToken = 'didi-portal-bound-mcp-key-xy7890';
  const orderId = 'synthetic-account-bound-order';
  let sent = 0, checked = 0;
  const seenKeys: string[] = [];
  const delegatedFetcher: typeof fetch = async (target, init) => {
    const key = new URL(String(target)).searchParams.get('key');
    assert.equal(key, didiToken);
    seenKeys.push(key);
    if (init?.method === 'POST') {
      const rpc = JSON.parse(String(init.body));
      if (rpc.method === 'tools/list') {
        const base = Object.entries(didiToolInputs).map(([name, schema]) => ({ name, inputSchema: z.toJSONSchema(schema, { io: 'input' }) }));
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [...base, ...extraOrderTools] } }),
          { headers: { 'content-type': 'application/json' } });
      }
      if (rpc.method === 'tools/call' && rpc.params?.name === 'taxi_create_order') {
        sent++;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { structuredContent: { orderId, status: '匹配中' } } }),
          { headers: { 'content-type': 'application/json' } });
      }
      if (rpc.method === 'tools/call' && rpc.params?.name === 'taxi_query_order') {
        checked++;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { structuredContent: { orderId, status: '司机已接单' } } }),
          { headers: { 'content-type': 'application/json' } });
      }
    }
    return f.provider.fetcher(target, init);
  };
  const accountPortalUrl = new URL('/account', g.config.PUBLIC_URL).href;
  const source = withDidiPAReads(
    async () => { throw new SourceReadFailure('No operator DiDi binding', { unavailable: true }); },
    true,
    { fetcher: delegatedFetcher, accountCredentials: credentials, accountPortalUrl },
  );
  const worker = new Worker(f.tasks, new OntologyAgent(f.db, f.metadata, f.tasks, createCapabilities(f.db, source), {
    model: 'selected-action', async run() { throw new Error('The selected Action must resume without model selection'); },
  }));
  const call = async (name: string, args: Record<string, unknown>) => {
    const value = await client.callTool({ name, arguments: args });
    assert(!value.isError, JSON.stringify(value.content));
    return JSON.parse((value.content[0] as { text: string }).text);
  };
  try {
    f.provider.flags.related = false;
    await syncAccountGrants(f.db, f.model);
    const grants = businessGrants(f.model).filter(grant => didiPAOrderAccountResources.has(grant.resource));
    const user = 'bound-didi', email = 'bound-didi@example.test', owner = g.owner(user);
    await setGrants(f.db, 'account-actions:' + owner, grants);
    if (role === 'operator') await setGrants(f.db, owner, [{ resource: 'Eigos', permission: 'manage_definition' }]);
    const { cookie } = await g.login(user, email);
    if (role === 'member') assert(await g.accounts.approveApplication(owner, email));
    const pageBefore = await g.page(cookie);
    assert.match(pageBefore, /个人滴滴 MCP 连接/);
    assert.match(pageBefore, /action="\/account\/didi-key"/);

    const token = await g.token(user, { issuedAt: Math.ceil(Date.now() / 1000) });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', g.url),
      { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));

    // 1. Before binding on /account, EstimateRide pauses with didi.authorize pointing to /account.
    const quoteArgs = {
      requestId: randomUUID(),
      action: { interface: { type: 'RideInquiry', action: 'estimate', implementation: 'RideRequest' }, input: route },
      read: { function: 'readRideEstimates', resultParameter: 'request' },
    };
    const firstQuote = await call('complete_with_action', quoteArgs);
    assert(await worker.runOne('interactive'));
    const pendingAuth = await call('get_task', { taskId: firstQuote.id });
    assert.equal(pendingAuth.state, 'input-required');
    assert.equal(pendingAuth.result.capability, didiPAAuthorizeCapability);
    assert.equal(pendingAuth.result.input.accountUrl, accountPortalUrl);
    assert.equal(pendingAuth.result.input.authorizationUrl, didiMcpConsole);

    // Invalid key rejected on portal POST; cross-origin rejected with 403.
    const badOrigin = await g.form('didi-key', cookie, new URLSearchParams({ token: didiToken }), 'https://evil.invalid');
    assert.equal(badOrigin.status, 403);
    const invalidRes = await g.form('didi-key', cookie, new URLSearchParams({ token: 'bad' }));
    assert.equal(invalidRes.status, 303);
    assert.equal(invalidRes.headers.get('location'), '/account?status=didi_invalid');

    // User binds their personal DiDi MCP key via /account.
    const bindRes = await g.form('didi-key', cookie, new URLSearchParams({ token: didiToken }));
    assert.equal(bindRes.status, 303);
    assert.equal(bindRes.headers.get('location'), '/account?status=didi_saved');
    const pageBound = await g.page(cookie);
    assert.match(pageBound, /••••7890/);
    assert.equal(pageBound.includes(didiToken), false, 'raw DiDi key must never be echoed in portal HTML');

    assert.equal(await credentials.read(g.owner('unrelated-member')), undefined);
    assert.equal((await g.call('/mcp/builder', token)).status, 403);

    // PA replies { status: 'account_bound' } and EIGOS resumes and completes the quote.
    await call('respond_to_task', { taskId: firstQuote.id, requestId: pendingAuth.result.requestId, response: { status: 'account_bound' } });
    assert(await worker.runOne('interactive'));
    const completedFirst = await call('get_task', { taskId: firstQuote.id });
    assert.equal(completedFirst.state, 'completed', JSON.stringify(completedFirst));
    assert.equal(completedFirst.result.accepted, true);
    assert.deepEqual(completedFirst.result.evidence, ['live_readonly']);
    assert.equal(completedFirst.result.estimates.length, 2);
    assert.equal(JSON.stringify(completedFirst).includes(didiToken), false);

    // 2. Subsequent EstimateRide runs directly with ZERO didi.authorize prompts!
    const secondQuote = await call('complete_with_action', { ...quoteArgs, requestId: randomUUID() });
    assert(await worker.runOne('interactive'));
    const completedSecond = await call('get_task', { taskId: secondQuote.id });
    assert.equal(completedSecond.state, 'completed', JSON.stringify(completedSecond));
    assert.equal(completedSecond.result.accepted, true);
    assert.equal(
      (await f.db.query(`SELECT 1 FROM ${f.schema}.pa_requests WHERE task_id=$1`, [secondQuote.id])).rowCount,
      0,
      'bound account must not prompt PA for DiDi authorization again',
    );

    assert.deepEqual([sent, checked], [0, 0]);

    // 3. Immediate ride booking skips didi.authorize and only pauses for user fare confirmation.
    const bookTask = await call('complete_with_action', {
      requestId: randomUUID(),
      action: { interface: { type: 'ImmediateRideBooking', action: 'book', implementation: 'DidiImmediateRide' }, input: route },
      read: { function: 'readDidiImmediateRide', resultParameter: 'ride' },
    });
    assert(await worker.runOne('interactive'));
    const confirmReq = await call('get_task', { taskId: bookTask.id });
    assert.equal(confirmReq.state, 'input-required');
    assert.equal(confirmReq.result.capability, 'ride.confirm_immediate_order');
    const fare = confirmReq.result.input.fares[0];
    await call('respond_to_task', {
      taskId: bookTask.id,
      requestId: confirmReq.result.requestId,
      response: {
        decision: 'confirm',
        quoteDigest: confirmReq.result.input.quoteDigest,
        category: fare.category,
        amountMinor: fare.amountMinor,
        currency: fare.currency,
        acceptVariableFinalFare: true,
      },
    });
    assert(await worker.runOne('interactive'));
    const booked = await call('get_task', { taskId: bookTask.id });
    assert.equal(booked.state, 'completed', JSON.stringify(booked));
    assert.equal(booked.result.state, 'ordered');
    assert.equal(booked.result.order.orderId, orderId);
    assert.equal(booked.result.order.evidence, 'live');
    assert.equal(booked.result.order.independentRead, true);
    assert.equal(JSON.stringify(booked).includes(didiToken), false);
    assert.deepEqual([sent, checked], [1, 1]);
    assert(seenKeys.length > 0 && seenKeys.every(k => k === didiToken));

    // 4. Unbinding on /account removes the key and subsequent tasks prompt didi.authorize again.
    const unbindRes = await g.form('didi-key/delete', cookie);
    assert.equal(unbindRes.status, 303);
    assert.equal(unbindRes.headers.get('location'), '/account?status=didi_removed');
    const afterUnbind = await call('complete_with_action', { ...quoteArgs, requestId: randomUUID() });
    assert(await worker.runOne('interactive'));
    const promptAgain = await call('get_task', { taskId: afterUnbind.id });
    assert.equal(promptAgain.state, 'input-required');
    assert.equal(promptAgain.result.capability, didiPAAuthorizeCapability);
  } finally {
    await client.close();
    await g.close();
    await f.close();
  }
}

for (const role of ['member', 'operator'] as const) {
  test(role + ' binds a personal DiDi connection and resumes and repeats a fare quote', () => verifyBoundDidiAccount(role));
}

test('DidiAccountCredentials forbids runtime DDL fallback and decouples encryption secret with legacy read fallback', async () => {
  const f = await fixture();
  const portalSecret = 'p'.repeat(32);
  const dedicatedSecret = 'd'.repeat(32);
  const owner = digest(['https://identity.example/', 'personal', 'didi-secret-migration']);
  const legacyToken = 'didi-legacy-portal-encrypted-token-1234';
  const rotatedToken = 'didi-dedicated-secret-encrypted-token-5678';
  try {
    await f.db.query(`INSERT INTO ${f.schema}.accounts(owner, email_hash) VALUES($1, $2)`, [owner, digest('didi-key@example.test')]);

    // 1. Short EIGOS_ACCOUNT_CREDENTIALS_SECRET is rejected at startup.
    assert.throws(
      () => configuredDidiAccountCredentials(f.db, { credentialsSecret: 'too-short', portalSecret }),
      /at least 32 characters/,
    );

    // 2. When EIGOS_ACCOUNT_CREDENTIALS_SECRET is unset, warns and falls back to EIGOS_PORTAL_SECRET.
    const warnings: string[] = [];
    const legacyStore = configuredDidiAccountCredentials(f.db, { portalSecret }, msg => warnings.push(msg));
    assert.ok(legacyStore);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /EIGOS_ACCOUNT_CREDENTIALS_SECRET/);
    await legacyStore.save(owner, legacyToken);
    assert.equal((await legacyStore.read(owner))?.token, legacyToken);

    // 3. Once EIGOS_ACCOUNT_CREDENTIALS_SECRET is configured, emits no warning, decrypts legacy rows via fallback,
    //    and encrypts all newly saved/updated keys exclusively with the dedicated secret.
    warnings.length = 0;
    const upgradedStore = configuredDidiAccountCredentials(
      f.db,
      { credentialsSecret: dedicatedSecret, portalSecret },
      msg => warnings.push(msg),
    );
    assert.ok(upgradedStore);
    assert.deepEqual(warnings, []);
    assert.equal((await upgradedStore.read(owner))?.token, legacyToken, 'existing legacy ciphertext remains readable on rollout');

    await upgradedStore.save(owner, rotatedToken);
    assert.equal((await upgradedStore.read(owner))?.token, rotatedToken);
    const portalOnlyStore = new DidiAccountCredentials(f.db, portalSecret);
    assert.equal(await portalOnlyStore.read(owner), undefined, 'newly encrypted key must not decrypt under EIGOS_PORTAL_SECRET');

    // 4. save() never executes runtime DDL when account_provider_credentials is missing.
    await f.db.query(`DROP TABLE ${f.schema}.account_provider_credentials`);
    await assert.rejects(
      () => upgradedStore.save(owner, rotatedToken),
      (error: { code?: string }) => error.code === '42P01',
      'save() must fail with 42P01 instead of attempting CREATE TABLE IF NOT EXISTS at request time',
    );
    const existsAfterSave = await f.db.query<{ rel: string | null }>(
      `SELECT to_regclass($1) AS rel`,
      [`${f.schema}.account_provider_credentials`],
    );
    assert.equal(existsAfterSave.rows[0]?.rel, null, 'table must not be created at request time');

    // Re-creating via lifecycle helper restores normal saves.
    await ensureAccountProviderCredentialsTable(f.db);
    await upgradedStore.save(owner, rotatedToken);
    assert.equal((await upgradedStore.read(owner))?.token, rotatedToken);
  } finally {
    await f.close();
  }
});

test('account_provider_credentials enforces strict PostgreSQL owner RLS across tenants under EIGOS_ENFORCE_OWNER_RLS=true', async () => {
  const f = await fixture();
  const role = 'eigos_cred_rls_' + f.schema.slice(-24);
  const secret = 'c'.repeat(48);
  let restricted: Database | undefined;
  let gateway: Awaited<ReturnType<typeof accountGateway>> | undefined;
  try {
    const installed = await installOwnerIsolation(f.db);
    assert.ok(
      installed.tables.includes(ACCOUNT_PROVIDER_CREDENTIALS_TABLE),
      'installOwnerIsolation must protect account_provider_credentials via strictPrivateTables registration',
    );
    await f.db.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic-only';
      GRANT USAGE ON SCHEMA ${f.db.schema} TO "${role}";
      GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA ${f.db.schema} TO "${role}";
      GRANT USAGE ON ALL SEQUENCES IN SCHEMA ${f.db.schema} TO "${role}"`);
    const url = new URL(process.env.EIGOS_TEST_DATABASE_URL!);
    url.username = role;
    restricted = new Database(url.href, f.schema, f.db.runtimeId, url.href, true);
    await assertOwnerIsolation(restricted);

    const accounts = new Accounts(f.db, 'open');
    const tenantA = 'a'.repeat(64);
    const tenantB = 'b'.repeat(64);
    await accounts.provision(tenantA, emailDigest('tenant-a@example.test'), undefined, { approvedAt: new Date() });
    await accounts.provision(tenantB, emailDigest('tenant-b@example.test'), undefined, { approvedAt: new Date() });

    const creds = new DidiAccountCredentials(restricted, secret);
    const tokenA = 'didi_rls_tenant_a_token_1234567890';
    const tokenB = 'didi_rls_tenant_b_token_0987654321';

    // Without an owner context, strict RLS denies reads and writes.
    assert.equal(await creds.read(tenantA), undefined);
    await assert.rejects(() => creds.save(tenantA, tokenA), /row-level security/);

    // Each tenant can save, read, and check status for its own row under db.withOwner().
    await restricted.withOwner(tenantA, () => creds.save(tenantA, tokenA));
    await restricted.withOwner(tenantB, () => creds.save(tenantB, tokenB));

    assert.equal((await restricted.withOwner(tenantA, () => creds.read(tenantA)))?.token, tokenA);
    assert.equal((await restricted.withOwner(tenantB, () => creds.read(tenantB)))?.token, tokenB);

    // Tenant A cannot read, update, delete, or insert Tenant B's credential rows.
    assert.equal(await restricted.withOwner(tenantA, () => creds.read(tenantB)), undefined);
    assert.deepEqual(await restricted.withOwner(tenantA, () => creds.status(tenantB)), { configured: false });
    const crossRead = await restricted.withOwner(tenantA, () =>
      restricted!.query(`SELECT owner FROM ${restricted!.schema}.account_provider_credentials`),
    );
    assert.deepEqual(crossRead.rows.map(r => r.owner), [tenantA]);
    const crossUpdate = await restricted.withOwner(tenantA, () =>
      restricted!.query(
        `UPDATE ${restricted!.schema}.account_provider_credentials SET key_hint = 'tampered' WHERE owner = $1`,
        [tenantB],
      ),
    );
    assert.equal(crossUpdate.rowCount, 0);
    await restricted.withOwner(tenantA, () => creds.remove(tenantB));
    assert.equal((await restricted.withOwner(tenantB, () => creds.read(tenantB)))?.token, tokenB, 'tenant A cannot delete tenant B row');
    await assert.rejects(
      () => restricted!.withOwner(tenantA, () => creds.save(tenantB, tokenA)),
      /row-level security/,
    );

    // Portal /account/didi-key routes work end-to-end against the RLS-restricted database role.
    gateway = await accountGateway({ ...f, db: restricted }, {
      signup: 'open',
      env: { EIGOS_ACCOUNT_CREDENTIALS_SECRET: secret },
    });
    const alice = await gateway.login('rls-portal-alice', 'rls-portal-alice@example.test');
    const portalToken = 'didi_portal_rls_verified_token_9876';
    const saveRes = await fetch(gateway.url + '/account/didi-key', {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Origin: gateway.config.PUBLIC_URL,
        Cookie: alice.cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ token: portalToken }).toString(),
    });
    assert.equal(saveRes.headers.get('location'), '/account?status=didi_saved');
    const pageHtml = await gateway.page(alice.cookie);
    assert.match(pageHtml, /••••9876/);
    const delRes = await fetch(gateway.url + '/account/didi-key/delete', {
      method: 'POST',
      redirect: 'manual',
      headers: { Origin: gateway.config.PUBLIC_URL, Cookie: alice.cookie },
    });
    assert.equal(delRes.headers.get('location'), '/account?status=didi_removed');
    assert.equal(await restricted.withOwner(gateway.owner('rls-portal-alice'), () => creds.read(gateway!.owner('rls-portal-alice'))), undefined);
  } finally {
    await gateway?.close();
    await restricted?.close();
    await f.db.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`).catch(() => {});
    await f.close();
  }
});
