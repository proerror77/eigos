import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { eigosAgentCard, SKILL_DISPLAY } from '../apps/gateway/a2a-eigos.js';
import {
  classifyConsumerActionAnnotations,
  classifyConsumerFunctionAnnotations,
} from '../apps/gateway/mcp-consumer.js';
import { digest } from '../packages/core/identity.js';
import { businessAgentProfiles } from '../packages/ontology/agent-profiles.js';
import { Ontology } from '../packages/ontology/model.js';
import { networkContract } from '../packages/ontology/network-contract.js';
import {
  operatorOnlyPeerCoordinationFunctions,
  orgScopedPeerCoordinationActions,
} from '../packages/ontology/peer-a2a.js';
import { businessGrants, setGrants, syncAccountGrants } from '../packages/runtime/access.js';
import { taskCatalogueScope } from '../packages/runtime/agent-catalogue.js';
import { initializeAutomation } from '../packages/runtime/automation.js';
import { Database } from '../packages/runtime/database.js';
import { assertOwnerIsolation, installOwnerIsolation } from '../packages/runtime/owner-isolation.js';
import { businessDefinition } from '../packages/solutions/eigos/definition.js';
import { assertEigosStartupIsolation } from '../packages/solutions/eigos/installation.js';
import { grantVmRuntime } from '../packages/solutions/eigos/vm-role.js';
import {
  APP_SQL_TABLE_ALLOWLIST,
  assertOntologyGovernance,
  checkOntologyGovernance,
  checkShadowSqlTables,
  scanShadowSqlTables,
} from '../scripts/ontology-governance.js';
import { accountGateway, type AccountGateway } from './account-harness.js';
import { fakeAmap, testConnection, type Recorded } from './amap-fixture.js';
import { fixture, principal } from './fixture.js';

const execFileAsync = promisify(execFile);

const parseToolJson = (result: { content?: unknown }) =>
  JSON.parse((result.content as { text: string }[])[0]!.text);

test('P0-1: Consumer MCP exposes real typed JSON schemas and accurate destructiveHint/openWorldHint safety annotations', async () => {
  const departureDate = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const amapCalls: Recorded[] = [];
  const folder = await mkdtemp(join(tmpdir(), 'eigos-p0-mcp-hygiene-'));
  let g: AccountGateway | undefined;
  const clients: Client[] = [];

  const f = await fixture(undefined, async (_actor, provider) => {
    assert.equal(provider, 'Fliggy');
    return {
      provider,
      bindingId: 'synthetic-fliggy-p0',
      async assertCurrent() {},
      async read(input) {
        const items = [{
          nativeId: 'synthetic-flight-p0',
          name: 'MU5101',
          url: 'https://example.test/synthetic-flight-p0',
          priceDisplay: '580 CNY',
          adultFareDisplay: null,
          journeys: [{
            kind: 'outbound',
            segments: [{
              flightNumber: 'MU5101',
              departureAirport: String(input.origin ?? 'SHA'),
              departureLocal: departureDate + ' 08:30',
              arrivalAirport: String(input.destination ?? 'PEK'),
              arrivalLocal: departureDate + ' 10:45',
            }],
          }],
        }];
        return {
          provider: 'Fliggy',
          accessMode: 'trial',
          bindingId: 'synthetic-fliggy-p0',
          evidence: 'synthetic',
          items,
          complete: false,
          cursor: null,
          observedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 180000).toISOString(),
          inputDigest: digest(input),
          contentDigest: digest({ items, complete: false, cursor: null }),
        };
      },
    };
  });

  try {
    const connection = await testConnection(folder);
    const betaConnection = join(folder, 'beta-amap.json');
    const { owner: _owner, ...shared } = JSON.parse(await readFile(connection, 'utf8'));
    await writeFile(betaConnection, JSON.stringify(shared), { mode: 0o600 });

    const gateway = g = await accountGateway(f, {
      signup: 'invite',
      env: { EIGOS_BETA_AMAP_CONNECTION_FILE: betaConnection },
      amapFetch: fakeAmap(amapCalls),
    });
    await syncAccountGrants(f.db, f.model);

    // Provision a Beta account with full business grants so all consumer action_* & function_* tools are advertised.
    const beta = await gateway.login('p0-beta-user', 'p0-beta@example.test');
    const inviteCode = await gateway.accounts.invite('p0-beta@example.test', 24);
    assert.equal(
      (await gateway.form('activate', beta.cookie, new URLSearchParams({ code: inviteCode }))).headers.get('location'),
      '/account',
    );
    const tokenResponse = await gateway.form('agent-token', beta.cookie);
    const flashCookie = tokenResponse.headers.getSetCookie().find(v => v.startsWith('__Host-eigos-account-token='))?.split(';')[0];
    assert(flashCookie, 'Expected agent token flash cookie');
    const tokenHtml = await (await fetch(`${gateway.url}/account`, {
      headers: { Cookie: `${beta.cookie}; ${flashCookie}` },
    })).text();
    const agentToken = tokenHtml.match(/id="agent-token" readonly value="(eigos_agent_[A-Za-z0-9_-]{43})"/)?.[1];
    assert(agentToken, 'Expected persistent eigos_agent_* token');

    await setGrants(f.db, 'account-actions:' + gateway.owner('p0-beta-user'), businessGrants(f.model));

    const client = new Client({ name: 'p0-hygiene-client', version: '1.0.0' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(gateway.url + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + agentToken } },
    }));

    const listed = await client.listTools();
    const byName = new Map(listed.tools.map(t => [t.name, t]));

    // 1. High-risk external booking, payment, and cancellation Actions MUST advertise destructiveHint=true & openWorldHint=true.
    for (const highRiskAction of [
      'action_BookDidiImmediateRide',
      'action_PayFliggyFlightBooking',
      'action_CancelDidiRideOrder',
      'action_ConfirmTableCheckReservation',
      'action_CreateFliggyHotelBooking',
      'action_SubmitLuckinPickup',
      'action_SubmitMcDonaldsDelivery',
      'action_ConfirmMerchantAgentBooking',
      'action_ExecuteEventTrip',
    ]) {
      const tool = byName.get(highRiskAction);
      assert.ok(tool, `Expected consumer tool ${highRiskAction}`);
      assert.deepEqual(
        tool.annotations,
        { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        `${highRiskAction} must advertise destructiveHint=true and openWorldHint=true`,
      );
      assert.doesNotMatch(tool.description ?? '', /Parameters: \$schema/, `${highRiskAction} leaked JSON Schema meta-keys`);
    }

    // 2. Typed JSON Schemas on high-risk Actions expose real properties, enums, consts, and required constraints.
    const bookRideSchema = byName.get('action_BookDidiImmediateRide')!.inputSchema as Record<string, any>;
    assert.equal(bookRideSchema.type, 'object');
    assert.equal(bookRideSchema.properties.requestId.type, 'string');
    assert.equal(bookRideSchema.properties.input.type, 'object');
    assert.equal(bookRideSchema.properties.input.properties.city.type, 'string');
    assert.equal(bookRideSchema.properties.input.properties.origin.type, 'string');
    assert.equal(bookRideSchema.properties.input.properties.destination.type, 'string');

    const cancelRideSchema = byName.get('action_CancelDidiRideOrder')!.inputSchema as Record<string, any>;
    assert.deepEqual(cancelRideSchema.required, ['requestId', 'input']);
    assert.equal(cancelRideSchema.properties.input.properties.confirmCancellation.const, true);
    assert.equal(cancelRideSchema.properties.input.properties.order.type, 'object');
    assert.match(cancelRideSchema.properties.input.properties.order.description, /DidiRideOrder/);
    assert.deepEqual(cancelRideSchema.properties.input.required, ['order', 'confirmCancellation']);

    const payFlightSchema = byName.get('action_PayFliggyFlightBooking')!.inputSchema as Record<string, any>;
    assert.equal(payFlightSchema.properties.input.properties.booking.type, 'object');
    assert.match(payFlightSchema.properties.input.properties.booking.description, /FliggyFlightBooking/);
    assert.deepEqual(payFlightSchema.properties.input.required, ['booking', 'approvedDigest', 'amountMinor']);

    const confirmTableSchema = byName.get('action_ConfirmTableCheckReservation')!.inputSchema as Record<string, any>;
    assert.equal(confirmTableSchema.properties.input.properties.commitment.type, 'object');
    assert.match(confirmTableSchema.properties.input.properties.commitment.description, /TableCheckReservation/);
    assert.deepEqual(confirmTableSchema.properties.input.required, ['commitment', 'approval', 'contact']);

    // 3. Internal draft/state Actions advertise destructiveHint=false & openWorldHint=false with full nested schemas.
    for (const internalDraftAction of [
      'action_CreateMultiLegTrip',
      'action_SaveScheduleActivity',
      'action_StageDiningActivity',
      'action_RegisterGeometry',
    ]) {
      const tool = byName.get(internalDraftAction);
      assert.ok(tool, `Expected internal draft tool ${internalDraftAction}`);
      assert.deepEqual(
        tool.annotations,
        { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        `${internalDraftAction} must be non-destructive and closed-world`,
      );
    }
    const multiLegSchema = byName.get('action_CreateMultiLegTrip')!.inputSchema as Record<string, any>;
    assert.deepEqual(
      multiLegSchema.properties.input.properties.legs.items.properties.kind.enum,
      ['flight', 'hotel', 'transfer', 'dinner', 'activity'],
    );
    assert.equal(multiLegSchema.properties.input.properties.startDate.format, 'date');

    // 4. External read-recording Actions advertise destructiveHint=false & openWorldHint=true, with defaulted fields optional.
    for (const externalReadAction of ['action_EstimateRide', 'action_SearchFliggyFlights', 'action_FindRestaurants']) {
      const tool = byName.get(externalReadAction);
      assert.ok(tool, `Expected external-read tool ${externalReadAction}`);
      assert.deepEqual(
        tool.annotations,
        { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        `${externalReadAction} must be non-destructive and open-world`,
      );
    }
    const searchFlightSchema = byName.get('action_SearchFliggyFlights')!.inputSchema as Record<string, any>;
    assert.deepEqual(searchFlightSchema.properties.input.required, ['origin', 'destination', 'departureDate']);
    assert.equal(searchFlightSchema.properties.input.properties.limit.default, 5);

    // 5. Read-only Functions advertise readOnlyHint=true, destructiveHint=false, and accurate openWorldHint.
    assert.deepEqual(byName.get('function_searchMapPlaces')?.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
    assert.deepEqual(byName.get('function_readComparedWeather')?.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
    assert.deepEqual(byName.get('function_validateMultiLegTrip')?.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });

    // 5b. Consumer /mcp must NOT expose the 8 org-scoped Peer A2A action_* tools (which fail 403 without forOrganization)
    //     or operator/solver-only ML ranking Functions, while keeping owner-scoped action_UpsertPeerProfile and all 12 dedicated peer_* MCP tools available.
    for (const excluded of orgScopedPeerCoordinationActions) {
      assert.equal(
        byName.has(`action_${excluded}`),
        false,
        `Org-scoped Peer A2A tool action_${excluded} must not be exposed on consumer /mcp`,
      );
    }
    for (const excludedFn of operatorOnlyPeerCoordinationFunctions) {
      assert.equal(
        byName.has(`function_${excludedFn}`),
        false,
        `Operator/solver-only Peer A2A tool function_${excludedFn} must not be exposed on consumer /mcp`,
      );
    }
    assert.ok(byName.has('action_UpsertPeerProfile'), 'Owner-scoped action_UpsertPeerProfile must remain available');
    for (const peerTool of [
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
      assert.ok(byName.has(peerTool), `Dedicated consumer MCP tool ${peerTool} must remain available`);
    }

    // 6. Zero consumer action_* / function_* tools degrade published schemas to untyped records or leak `$schema`.
    const actionDefByName = new Map(businessDefinition.actionTypes.map(a => [a.apiName, a]));
    const fnDefByName = new Map(businessDefinition.functionTypes.map(fn => [fn.apiName, fn]));
    const dynamicTools = listed.tools.filter(t => t.name.startsWith('action_') || t.name.startsWith('function_'));
    assert(dynamicTools.length > 150, `Expected >150 dynamic consumer tools, got ${dynamicTools.length}`);
    for (const tool of dynamicTools) {
      assert.doesNotMatch(tool.description ?? '', /Parameters: \$schema/, `Tool ${tool.name} description leaked $schema`);
      const inputField = (tool.inputSchema as Record<string, any>).properties?.input as Record<string, any> | undefined;
      assert.ok(inputField, `Tool ${tool.name} missing input schema`);
      assert.equal('$schema' in inputField, false, `Tool ${tool.name} leaked nested $schema`);
      const publishedParams = tool.name.startsWith('action_')
        ? actionDefByName.get(tool.name.slice('action_'.length))?.parameters
        : fnDefByName.get(tool.name.slice('function_'.length))?.parameters;
      assert.ok(publishedParams, `Expected published schema for ${tool.name}`);
      const publishedProps = (publishedParams as Record<string, any>).properties as Record<string, unknown> | undefined;
      if (publishedProps && Object.keys(publishedProps).length > 0) {
        assert.deepEqual(
          Object.keys(inputField.properties ?? {}).sort(),
          Object.keys(publishedProps).sort(),
          `Tool ${tool.name} stripped or altered published parameter keys`,
        );
      } else if (Array.isArray((publishedParams as Record<string, any>).anyOf)) {
        assert(Array.isArray(inputField.anyOf), `Tool ${tool.name} dropped published anyOf union`);
      } else if (Array.isArray((publishedParams as Record<string, any>).oneOf)) {
        assert(Array.isArray(inputField.oneOf), `Tool ${tool.name} dropped published oneOf union`);
      }
    }

    // 7. Typed schema validation enforces constraints at callTool time while allowing omitted defaulted fields.
    const rejectedCancel = await client.callTool({
      name: 'action_CancelDidiRideOrder',
      arguments: {
        requestId: 'p0-invalid-cancel',
        input: { order: { type: 'DidiRideOrder', id: 'ord-1' }, confirmCancellation: false },
      },
    });
    assert.equal(rejectedCancel.isError, true, 'Invalid confirmCancellation=false must be rejected by MCP schema');

    const rejectedMap = await client.callTool({
      name: 'function_searchMapPlaces',
      arguments: { input: {} },
    });
    assert.equal(rejectedMap.isError, true, 'Missing required query parameter must be rejected by MCP schema');

    // Omitting `limit` (which carries default=5) must succeed and execute cleanly.
    const flightSubmit = await client.callTool({
      name: 'action_SearchFliggyFlights',
      arguments: {
        requestId: 'p0-default-limit-flight',
        input: { origin: 'SHA', destination: 'PEK', departureDate },
      },
    });
    assert(!flightSubmit.isError, JSON.stringify(flightSubmit));
    assert.equal(parseToolJson(flightSubmit).state, 'submitted');

    // Direct unit check on annotation helpers across all published actions & read-only functions.
    const fnByName = new Map(businessDefinition.functionTypes.map(fn => [fn.apiName, fn]));
    for (const action of businessDefinition.actionTypes) {
      const ann = classifyConsumerActionAnnotations(action, action.function ? fnByName.get(action.function) : undefined);
      assert.equal(ann.readOnlyHint, false);
      assert.equal(ann.idempotentHint, true);
    }
    for (const fn of businessDefinition.functionTypes.filter(item => !item.edits)) {
      const ann = classifyConsumerFunctionAnnotations(fn);
      assert.equal(ann.readOnlyHint, true);
      assert.equal(ann.destructiveHint, false);
    }
  } finally {
    await Promise.allSettled(clients.map(c => c.close()));
    await g?.close();
    await f.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test('P0-2: Server startup verifies Peer A2A FORCE RLS fail-closed when owner isolation is enabled', async () => {
  const f = await fixture();
  const role = 'eigos_p0_rls_' + f.schema.slice(-24);
  let restricted: Database | undefined;

  try {
    // 1. When ownerIsolation is disabled, startup isolation check is a clean no-op.
    assert.equal(f.db.ownerIsolation, false);
    await assertEigosStartupIsolation(f.db);

    // 2. Install full owner isolation + unprivileged runtime role.
    await f.db.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic-only'`);
    await installOwnerIsolation(f.db);
    await f.db.transaction(client => grantVmRuntime(f.db, role, client));

    const url = new URL(process.env.EIGOS_TEST_DATABASE_URL!);
    url.username = role;
    url.password = 'synthetic-only';
    restricted = new Database(url.href, f.schema, f.db.runtimeId, url.href, true);

    await assertOwnerIsolation(restricted);
    await assertEigosStartupIsolation(restricted);

    // 3. Remove FORCE ROW LEVEL SECURITY on peer_auth_tokens -> startup check MUST fail closed!
    await f.db.query(`ALTER TABLE ${f.db.schema}.peer_auth_tokens NO FORCE ROW LEVEL SECURITY`);
    await assert.rejects(
      () => assertEigosStartupIsolation(restricted!),
      /Peer A2A coordination tables require ENABLE \+ FORCE ROW LEVEL SECURITY and restrictive policies/,
    );

    // 4. Real server entrypoint (apps/indexer/main.ts) with EIGOS_ENFORCE_OWNER_RLS=true MUST fail closed at boot!
    let bootFailed = false;
    try {
      await execFileAsync(process.execPath, ['--import', 'tsx', 'apps/indexer/main.ts'], {
        env: {
          ...process.env,
          DATABASE_URL: url.href,
          EIGOS_PG_SCHEMA: f.schema,
          EIGOS_ENFORCE_OWNER_RLS: 'true',
        },
        timeout: 15000,
      });
    } catch (error) {
      bootFailed = true;
      const err = error as { code?: number; stderr?: string };
      assert.notEqual(err.code, 0);
      assert.match(
        err.stderr ?? '',
        /Peer A2A coordination tables require ENABLE \+ FORCE ROW LEVEL SECURITY and restrictive policies/,
      );
    }
    assert.equal(bootFailed, true, 'Server boot with EIGOS_ENFORCE_OWNER_RLS=true must fail closed when Peer A2A FORCE RLS is missing');

    // 5. Restoring FORCE RLS makes startup verification pass again.
    await f.db.query(`ALTER TABLE ${f.db.schema}.peer_auth_tokens FORCE ROW LEVEL SECURITY`);
    await assertEigosStartupIsolation(restricted);
  } finally {
    await restricted?.close();
    await f.db.query(`DROP OWNED BY "${role}"`).catch(() => {});
    await f.db.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    await f.close();
  }
});

test('P0-3: Admin CLI scripts/ontology.ts dispatches provision-automations and provision-scenario-evaluations cleanly', async () => {
  const f = await fixture();
  try {
    await initializeAutomation(f.db);
    await setGrants(f.db, principal.owner, [
      ...businessGrants(f.model),
      { resource: 'Eigos', permission: 'manage_definition' },
      { resource: 'Eigos', permission: 'edit_definition' },
    ]);

    const cliEnv = {
      ...process.env,
      DATABASE_URL: process.env.EIGOS_TEST_DATABASE_URL!,
      EIGOS_PG_SCHEMA: f.schema,
      EIGOS_PUBLISHER_SUBJECT: principal.owner,
    };

    const automationsRes = await execFileAsync(
      process.execPath,
      ['--import', 'tsx', 'scripts/ontology.ts', 'provision-automations'],
      { env: cliEnv, timeout: 60000 },
    );
    const automationsJson = JSON.parse(automationsRes.stdout.trim()) as {
      workflows: unknown[];
      rules: unknown[];
    };
    assert(automationsJson.workflows.length >= 3, 'provision-automations must provision workflows via scripts/ontology.ts');
    assert(automationsJson.rules.length >= 7, 'provision-automations must provision rules via scripts/ontology.ts');

    const evalsRes = await execFileAsync(
      process.execPath,
      ['--import', 'tsx', 'scripts/ontology.ts', 'provision-scenario-evaluations', 'p0-cli-ns'],
      { env: cliEnv, timeout: 60000 },
    );
    const evalsJson = JSON.parse(evalsRes.stdout.trim()) as {
      scenarios: unknown[];
      suite: { id: string };
    };
    assert(evalsJson.scenarios.length >= 2, 'provision-scenario-evaluations must provision scenarios via scripts/ontology.ts');
    assert.ok(evalsJson.suite?.id, 'provision-scenario-evaluations must provision an evaluation suite');
  } finally {
    await f.close();
  }
});

test('P0-4: AgentCard has zero prompt leakage, RideQuote/DidiImmediateBooking have zero trigger collisions, and EigosNetwork contract is documented', () => {
  // 1. Every businessAgentProfile MUST have an explicit SKILL_DISPLAY entry (zero prompt slicing fallback).
  for (const profile of businessAgentProfiles) {
    const entry = SKILL_DISPLAY[profile.apiName];
    assert.ok(entry, `businessAgentProfile '${profile.apiName}' is missing from SKILL_DISPLAY in apps/gateway/a2a-eigos.ts`);
    assert(entry.name.trim().length > 0, `SKILL_DISPLAY['${profile.apiName}'].name must be non-empty`);
    assert(entry.summary.trim().length > 0, `SKILL_DISPLAY['${profile.apiName}'].summary must be non-empty`);
  }

  for (const previouslyMissing of [
    'AmapRideQuote',
    'PartnerRideQuote',
    'MarketplaceSearch',
    'TaobaoInstantDelivery',
    'Hema',
    'McDonalds',
    'MultiLegTripPlanning',
  ]) {
    assert.ok(SKILL_DISPLAY[previouslyMissing], `Expected SKILL_DISPLAY entry for ${previouslyMissing}`);
  }

  const card = eigosAgentCard('https://eigos.example.test');
  for (const skill of card.skills) {
    assert(!skill.description.endsWith('...'), `AgentCard skill '${skill.id}' leaked truncated prompt: ${skill.description}`);
    for (const leakedDirective of ['complete_with_action', 'resultParameter', 'listMcDonaldsDeliveryStores', 'storeCode', 'beCode']) {
      assert(
        !skill.description.includes(leakedDirective),
        `AgentCard skill '${skill.id}' leaked internal prompt directive '${leakedDirective}'`,
      );
    }
  }

  // 2. Zero overlapping trigger terms between RideQuote and DidiImmediateBooking (and across ALL profiles).
  const rideQuote = businessAgentProfiles.find(p => p.apiName === 'RideQuote')!;
  const didiBooking = businessAgentProfiles.find(p => p.apiName === 'DidiImmediateBooking')!;
  const quoteTerms = new Set(rideQuote.terms.map(t => t.trim().toLowerCase()));
  const bookingTerms = new Set(didiBooking.terms.map(t => t.trim().toLowerCase()));
  const overlap = [...quoteTerms].filter(t => bookingTerms.has(t));
  assert.deepEqual(overlap, [], `RideQuote and DidiImmediateBooking still share trigger terms: ${overlap.join(', ')}`);

  const model = new Ontology(businessDefinition);
  const canDefine = () => true;
  for (const quoteQuery of ['帮我叫个车去机场多少钱', '从公司到机场打个车要多久', '叫车估价去虹桥']) {
    const names = taskCatalogueScope(model, { canDefine }, { requestId: 'q', message: quoteQuery }).profiles.map(p => p.apiName);
    assert(names.includes('RideQuote'), `Quote query '${quoteQuery}' must trigger RideQuote`);
    assert(!names.includes('DidiImmediateBooking'), `Quote query '${quoteQuery}' must not trigger DidiImmediateBooking`);
  }
  for (const bookingQuery of ['帮我叫车去机场', '立即叫车去外滩', '下单叫车', '帮我叫辆车']) {
    const names = taskCatalogueScope(model, { canDefine }, { requestId: 'b', message: bookingQuery }).profiles.map(p => p.apiName);
    assert(names.includes('DidiImmediateBooking'), `Booking query '${bookingQuery}' must trigger DidiImmediateBooking`);
    assert(!names.includes('RideQuote'), `Booking query '${bookingQuery}' must not trigger RideQuote`);
  }

  // 3. EigosNetwork v2 pinned import contract: all 4 interfaces remain advertised to preserve pinned digest compatibility
  //    with tests/36-network-contract.test.ts and tests/58-dynamic-perception-wave4.test.ts.
  //    All 4 v2 interfaces now have live concrete implementers (0 orphan interfaces across Eigos).
  assert.equal(networkContract.version, '2');
  assert.deepEqual(
    networkContract.interfaceTypes.map(i => i.apiName),
    ['Commitment', 'TableReservation', 'HotelStay', 'RideCommitment'],
  );
  assert(model.concreteTypes('NetTableReservation').length >= 3);
  assert.deepEqual(model.concreteTypes('NetHotelStay'), ['FliggyHotelBooking']);
  assert.deepEqual(model.concreteTypes('NetRideCommitment'), ['DidiRideOrder']);
});

test('P0-5: CI governance guards against shadow-SQL drift, untagged Action effects, and trigger term collisions', async () => {
  const model = new Ontology(businessDefinition);
  assertOntologyGovernance(businessDefinition, model);

  // 1. Live repo scan matches ONLY the explicitly categorized allowlist.
  assert.deepEqual(checkShadowSqlTables(), []);
  const discovered = scanShadowSqlTables();
  const discoveredTables = new Set(discovered.map(d => d.table));
  for (const table of ['account_provider_credentials', 'peer_auth_tokens', 'vm_installation']) {
    assert(discoveredTables.has(table), `Expected allowlisted table '${table}' to be discovered by scanShadowSqlTables()`);
    assert.ok(APP_SQL_TABLE_ALLOWLIST[table], `Expected '${table}' in APP_SQL_TABLE_ALLOWLIST`);
  }
  assert.equal(APP_SQL_TABLE_ALLOWLIST.account_provider_credentials!.category, 'encrypted_secrets');
  assert.equal(APP_SQL_TABLE_ALLOWLIST.peer_auth_tokens!.category, 'auth_iam');
  assert.equal(APP_SQL_TABLE_ALLOWLIST.vm_installation!.category, 'ops_runtime');
  for (const retiredTable of ['peer_profiles', 'peer_connections', 'coordination_sessions', 'coordination_participants']) {
    assert.equal(APP_SQL_TABLE_ALLOWLIST[retiredTable], undefined, `Retired Peer A2A shadow table '${retiredTable}' must not remain allowlisted`);
    assert.equal(discoveredTables.has(retiredTable), false, `Retired Peer A2A shadow table '${retiredTable}' must not be declared`);
  }

  // 2. Synthetic temp repo containing an unauthorized shadow-SQL table MUST be rejected!
  const tempRoot = await mkdtemp(join(tmpdir(), 'eigos-shadow-sql-guard-'));
  try {
    await mkdir(join(tempRoot, 'packages/capabilities/shadow'), { recursive: true });
    await mkdir(join(tempRoot, 'packages/runtime'), { recursive: true });
    // Foundry-materialized packages/runtime/ is excluded from the app-level shadow-SQL check.
    await writeFile(
      join(tempRoot, 'packages/runtime/core.js'),
      'export const sql = `CREATE TABLE IF NOT EXISTS ${s}.runtime_internal (id text PRIMARY KEY)`;\n',
    );
    // Unauthorized domain shadow table under packages/capabilities/ MUST fail governance.
    await writeFile(
      join(tempRoot, 'packages/capabilities/shadow/schema.ts'),
      'export const ddl = `CREATE TABLE IF NOT EXISTS ${s}.shadow_hotel_orders (id text PRIMARY KEY)`;\n',
    );
    const sqlViolations = checkShadowSqlTables(tempRoot);
    assert.equal(sqlViolations.length, 1);
    assert.equal(sqlViolations[0]!.rule, 'no-shadow-sql-tables');
    assert.match(sqlViolations[0]!.message, /shadow_hotel_orders/);

    // Declaring an allowlisted table in an unexpected file MUST also fail governance.
    await writeFile(
      join(tempRoot, 'packages/capabilities/shadow/schema.ts'),
      'export const ddl = `CREATE TABLE IF NOT EXISTS ${s}.peer_auth_tokens (id uuid PRIMARY KEY)`;\n',
    );
    const locViolations = checkShadowSqlTables(tempRoot);
    assert.equal(locViolations.length, 1);
    assert.equal(locViolations[0]!.rule, 'shadow-sql-table-location');
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }

  // 3. Governance also catches regressions in Action effect tagging and AgentProfile trigger collisions.
  const broken = structuredClone(businessDefinition);
  broken.actionTypes.find(a => a.apiName === 'BookDidiImmediateRide')!.typeClasses = [];
  broken.agentProfiles!.find(p => p.apiName === 'DidiImmediateBooking')!.terms.push('打个车');
  const violations = checkOntologyGovernance(broken, new Ontology(broken));
  const rules = new Set(violations.map(v => v.rule));
  assert(rules.has('action-effect-type-class-required'));
  assert(rules.has('agent-profile-trigger-collision'));
});
