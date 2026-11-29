import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { businessGrants, setGrants } from '../../packages/runtime/access.js';
import { principal } from '../fixture.js';
import { fixture, route } from '../fixture.js';
import { planningInput, calendarAnswer } from '../planning-fixture.js';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const ended = once(child, 'exit');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  try { await ended; } finally { clearTimeout(timer); }
}
test('separate Gateway and Worker complete inquiries and PA calendar scenarios on the original PostgreSQL tasks', async t => {
  const f = await fixture(), token = 'process-test-token-'.repeat(3);
  await setGrants(f.db,principal.owner,[...businessGrants(f.model),{resource:'Eigos',permission:'edit_definition'},{resource:'Eigos/datasource/DidiPlaces',permission:'ingest_source'}]);
  const portServer = createServer().listen(0, '127.0.0.1'); await once(portServer, 'listening');
  const address = portServer.address(); assert(address && typeof address !== 'string'); const port = address.port;
  await new Promise<void>(resolve => portServer.close(() => resolve()));
  const env = { ...process.env, DATABASE_URL: process.env.EIGOS_TEST_DATABASE_URL, EIGOS_PG_SCHEMA: f.schema, EIGOS_AUTH_MODE: 'development', EIGOS_DEV_TOKEN: token, PUBLIC_URL: `http://127.0.0.1:${port}`, PORT: String(port) };
  const gateway = fork(new URL('../../apps/gateway/main.js', import.meta.url), [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const worker = fork(new URL('./worker.js', import.meta.url), [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const indexer=fork(new URL('../../apps/indexer/main.js',import.meta.url),[],{env,stdio:['ignore','pipe','pipe','ipc']});
  const url = env.PUBLIC_URL, headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  try {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (await fetch(url + '/health').then(response => response.ok).catch(() => false)) break;
      await delay(50);
    }
    const started = performance.now();
    const input = { requestId: 'e2e-route', message: '上海从青禾虚构园区到前滩太古里，只询价', route };
    const submitted = await fetch(url + '/tasks', { method: 'POST', headers, body: JSON.stringify(input) });
    assert.equal(submitted.status, 200);
    let task = await submitted.json() as { id: string; state: string; result: { accepted: boolean; estimates: unknown[] } };
    while (['working', 'submitted'].includes(task.state) && performance.now() - started < 20000) {
      await delay(25); task = await (await fetch(url + '/tasks/' + task.id, { headers })).json() as typeof task;
    }
    assert.equal(task.state, 'completed', JSON.stringify(task));
    assert.equal(task.result.accepted, false); assert.equal(task.result.estimates.length, 2);
    assert(performance.now() - started < 20000);
    const again = await (await fetch(url + '/tasks', { method: 'POST', headers, body: JSON.stringify(input) })).json() as typeof task;
    assert.equal(again.id, task.id);
    const quoteElapsed=Math.round(performance.now()-started);
    const client=new Client({name:'synthetic-calendar-pa',version:'1'});
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(url+'/mcp'),{requestInit:{headers}}));
      const call=async(name:string,args:Record<string,unknown>)=>{
        const response=await client.callTool({name,arguments:args});assert(!response.isError,JSON.stringify(response));
        return JSON.parse((response.content as {text:string}[])[0]!.text);
      };
      const rideCardTool = (await client.listTools()).tools.find(tool => tool.name === 'show_didi_ride');
      assert.deepEqual(rideCardTool?._meta?.ui, { resourceUri: 'ui://eigos/didi-ride-card.html' });
      const resource = await client.readResource({ uri: 'ui://eigos/didi-ride-card.html' });
      const view = resource.contents[0];
      assert(view && 'text' in view);
      assert.equal(view.mimeType, 'text/html;profile=mcp-app');
      assert.match(view.text, /ui\/notifications\/tool-result/);
      const card = await client.callTool({ name: 'show_didi_ride', arguments: { taskId: task.id } });
      assert(!card.isError, JSON.stringify(card));
      const { prices } = z.object({
        kind: z.literal('quote'), simulated: z.literal(true), origin: z.literal(route.origin), destination: z.literal(route.destination),
        prices: z.array(z.object({ name: z.string(), fare: z.string(), expiresAt: z.iso.datetime() })),
      }).parse(card.structuredContent);
      assert.deepEqual(prices.map(({ name, fare }) => [name, fare]).sort(), [['专车', '100-120元'], ['快车', '¥73.05']]);
      assert(prices.every(price => Date.parse(price.expiresAt) > Date.now()));
      assert.match((card.content as { text: string }[])[0]!.text, /模拟报价/);
      assert(!JSON.stringify(card).includes('PRIVATE_ORDER_TOKEN'));
      const definition = await call('ontology_raw_definition', {});
      assert(definition.sharedProperties.some((item: {apiName:string}) => item.apiName === 'BusinessName'));
      assert(definition.valueTypes.some((item: {apiName:string}) => item.apiName === 'Timestamp'));
      assert(definition.structTypes.some((item: {apiName:string}) => item.apiName === 'Coordinates'));
      const requests = await call('query_ontology', {query:{type:'RideRequest',filter:{op:'eq',property:'estimateCount',value:2}}});
      assert.equal(requests.items.length, 1);
      assert.equal(requests.items[0].properties.estimateCount, 2);
      const summary = await call('ontology_aggregate_set', {set:{op:'query',query:{type:'RideRequest'}},metrics:{estimates:{op:'sum',property:'estimateCount'}}});
      assert.equal(summary.items[0].metrics.estimates, 2);
      const saved = await call('ontology_save_set', {requestId:'e2e-completed-inquiries',name:'Completed inquiries',mode:'dynamic',set:{op:'query',query:{type:'RideRequest',filter:{op:'gte',property:'estimateCount',value:1}}}});
      assert.equal((await call('ontology_evaluate_set', {set:{op:'saved',id:saved.id}})).items[0].ref.id, requests.items[0].ref.id);
      const observedAt=new Date().toISOString();
      const indexed=await call('ontology_submit_index',{source:'DidiPlaces',stream:'process-stream',offset:1,mode:'stream',observedAt,
        rows:[{id:'process-indexed-place',name:'Indexed place',city:'上海',address:'上海',coordinates:{lat:31.2,lng:121.5},coordinateSystem:'GCJ-02',sourceBinding:'synthetic',observedAt}]});
      const indexDeadline=Date.now()+15000;
      let indexStatus=await call('ontology_index_status',{id:indexed.id});
      while(indexStatus.state==='pending'&&Date.now()<indexDeadline){await delay(25);indexStatus=await call('ontology_index_status',{id:indexed.id});}
      assert.equal(indexStatus.state,'applied',JSON.stringify(indexStatus));
      assert.equal((await call('query_ontology',{query:{type:'Place',where:{id:'process-indexed-place'}}})).items.length,1);
      assert((await call('query_ontology',{query:{type:'Location',filter:{op:'gt',property:'coordinates.lat',value:31}}})).items.length > 0);
      const planning=planningInput(),created=await call('submit_task',{requestId:'e2e-calendar',message:JSON.stringify({planning})});
      const poll=async(taskId=created.id)=>{
        const until=Date.now()+15000;
        for(;;){const current=await call('get_task',{taskId});if(!['working','submitted'].includes(current.state))return current;
          if(Date.now()>until)throw new Error('Calendar task did not reach its next state');await delay(25);}
      };
      const waiting=await poll();assert.equal(waiting.state,'input-required');assert.equal(waiting.result.capability,'calendar.freebusy');
      const answer={requestId:waiting.result.requestId,response:calendarAnswer(planning)};
      const resumed=await fetch(url+'/a2a',{method:'POST',headers:{...headers,'A2A-Version':'1.0'},body:JSON.stringify({jsonrpc:'2.0',id:2,method:'SendMessage',params:{message:{messageId:'calendar-response',taskId:created.id,role:'ROLE_USER',parts:[{data:{paResponse:answer},mediaType:'application/json'}]}}})});
      const response=await resumed.json() as {result?:{task?:{id:string};id?:string};error?:unknown};assert(!response.error,JSON.stringify(response));
      const completed=await poll();assert.equal(completed.id,created.id);assert.equal(completed.state,'completed',JSON.stringify(completed));
      assert.equal(completed.result.validation.valid,true);assert.equal(completed.result.activities.length,1);assert.equal(completed.result.externalCalendarUpdated,false);
      const scenarioId=completed.result.scenarioId;
      const scenarioMetadata = await call('query_ontology', {query:{type:'OntologyScenario',where:{id:scenarioId}}});
      assert.equal(scenarioMetadata.items[0].properties.state, 'open');
      const live=await call('query_ontology',{query:{type:'ScheduledActivity'}});assert.equal(live.items.length,0);
      const scenario=await call('query_ontology',{scenarioId,query:{type:'ScheduledActivity'}});assert.equal(scenario.items.length,1);
      const recommendation=await call('evaluate_ontology',{scenarioId,function:'recommendSchedule',input:{
        plan:completed.result.plan.ref,activities:[scenario.items[0].ref],objective:'earliest_finish',
      }});
      assert.equal(recommendation.status,'optimal');
      assert.equal(recommendation.moves[0].activity.id,scenario.items[0].ref.id);
      const logQuery={type:'ProcessLog',from:{object:completed.result.plan.ref,link:'stateLogs'}};
      const proposedLogs=await call('query_ontology',{scenarioId,query:logQuery});
      assert.equal(proposedLogs.items.length,1);assert.equal(proposedLogs.items[0].properties.newState,'prepared');
      const diff=await call('inspect_scenario',{scenarioId});
      const alternative = await call('create_scenario', { requestId: 'e2e-alternative', name: 'Alternative' });
      const sharedMetric = { name: 'valid', function: 'validateSchedule', path: ['valid'], input: { plan: completed.result.plan.ref } };
      const compared = await call('ontology_compare_scenarios', {
        scenarios: [{ id: scenarioId, revision: diff.revision }, { id: alternative.id, revision: alternative.revision }],
        metrics: [sharedMetric],
      });
      assert.deepEqual(compared.scenarios.map((row: { changes: { objectsCreated: number } }) => row.changes.objectsCreated), [1, 0]);
      assert.equal(compared.baseline.metrics.valid, true);
      const plan = (await call('query_ontology', { query: { type: 'SchedulePlan', where: { id: completed.result.plan.ref.id } } })).items[0];
      const calendar = (await call('query_ontology', { query: { type: 'CalendarAvailability' } })).items[0];
      const trial = await call('ontology_trial_scenarios', {
        cases: [{ name: 'scheduled', inputs: { plan: plan.ref }, evidence: [
          { object: plan.ref, revision: plan.revision }, { object: calendar.ref, revision: calendar.revision },
        ] }],
        variants: [{ name: 'baseline', steps: [] }, { name: 'candidate', steps: [{
          kind: 'action', name: 'allocate', action: 'SaveScheduleActivity', input: {
            plan: { input: 'plan' }, id: { value: 'trial-activity' }, name: { value: 'Trial activity' },
            start: { value: completed.result.activities[0].properties.start }, end: { value: completed.result.activities[0].properties.end },
          },
        }] }],
        metrics: [{ ...sharedMetric, input: { plan: { input: 'plan' } } }],
      });
      assert.equal(trial.mode, 'offline');
      assert.deepEqual(trial.cases[0].variants.map((row: { metrics: { valid: boolean } }) => row.metrics.valid), [true, true]);
      assert.equal(trial.cases[0].variants[1].changes.objectsCreated, 1);
      assert.equal((await call('query_ontology', { query: { type: 'ScheduledActivity' } })).items.length, 0);
      await call('apply_ontology_action',{requestId:'e2e-explicit-merge',action:'CommitSchedulePlan',input:{plan:completed.result.plan.ref,scenarioId,revision:diff.revision}});
      assert.equal((await call('query_ontology',{query:{type:'ScheduledActivity'}})).items.length,1);
      assert.equal((await call('query_ontology',{query:{type:'OntologyScenario',where:{id:scenarioId}}})).items[0].properties.state, 'merged');
      const readback = await call('evaluate_ontology', {function:'readSchedulePlan',input:{plan:completed.result.plan.ref}});
      assert.equal(readback.activities.length, 1); assert.equal(readback.validation.valid, true);
      const planLogs=await call('ontology_follow_links',{object:completed.result.plan.ref,link:'stateLogs'});
      assert.equal(planLogs.length,2);assert.equal(planLogs[1].properties.newState,'confirmed');
      assert.equal(planLogs[1].properties.requestId,'e2e-explicit-merge');
      const history=await fetch(url+'/ontology/query',{method:'POST',headers,body:JSON.stringify({query:logQuery})});
      assert.equal(history.status,200);
      assert.deepEqual((await history.json() as {items:unknown[]}).items,planLogs);
      t.diagnostic(JSON.stringify({calendarTask:created.id,PA:'synthetic free/busy',submission:'MCP',continuation:'A2A',scenarioMerge:'explicit MCP Action',externalCalendarUpdated:false}));
      const luma=await call('submit_task',{requestId:'e2e-luma',message:'luma discovery'}),lumaWait=await poll(luma.id);
      assert.equal(lumaWait.state,'input-required');assert.equal(lumaWait.result.capability,'luma.events.read');
      assert((await call('list_pa_requests',{})).items.some((item:{taskId:string})=>item.taskId===luma.id));
      const eventStart=new Date(Date.now()+7200000).toISOString();
      await call('respond_to_task',{taskId:luma.id,requestId:lumaWait.result.requestId,response:{status:'available',accountRef:'synthetic-grok-account',source:'https://mcp.luma.com',observedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+240000).toISOString(),complete:true,cursor:null,proofDigest:'a'.repeat(64),items:[{nativeId:'evt-e2e',name:'Synthetic event',url:'https://luma.com/synthetic',status:'active',start:eventStart,end:new Date(Date.parse(eventStart)+3600000).toISOString(),timeZone:'Asia/Shanghai',address:'Synthetic venue',locationPrecision:'exact',registrationOpen:true,approvalRequired:false,startingPrice:0,currency:'CNY'}]}});
      const lumaDone=await poll(luma.id);assert.equal(lumaDone.state,'completed',JSON.stringify(lumaDone));
      const event=lumaDone.result.items[0].ref;
      const registration=await call('apply_ontology_action',{requestId:'e2e-register-proposal',interface:{type:'AttendableEvent',object:event,action:'register'},input:{event,ticketId:'free-ticket',sourceTaskId:luma.id}});
      const registrationData=(await call('query_ontology',{query:{type:'EventRegistration',where:{id:registration.id}}})).items[0];
      await call('apply_ontology_action',{requestId:'e2e-register-permit',action:'AuthorizeEventRegistration',input:{registration,revision:registrationData.revision,expiresAt:new Date(Date.now()+120000).toISOString()}});
      let request;const inboxDeadline=Date.now()+15000;
      while(!request&&Date.now()<inboxDeadline){request=(await call('list_pa_requests',{})).items.find((item:{request:{capability:string}})=>item.request.capability==='luma.participant.register');if(!request)await delay(25);}
      assert(request);assert.equal(request.sourceTaskId,luma.id);
      await call('respond_to_task',{taskId:request.taskId,requestId:request.request.requestId,response:{status:'confirmed',eventId:'evt-e2e',ticketId:'free-ticket',registrationId:'reg-e2e-original',participantRef:'synthetic-participant',accountRef:'synthetic-grok-account',amountMinor:'0',independentRead:true,observedAt:new Date().toISOString(),proofDigest:'b'.repeat(64)}});
      assert.equal((await poll(request.taskId)).state,'completed');
      const registered=(await call('evaluate_ontology',{function:'readEventRegistration',input:{registration}})).registration;
      assert.equal(registered.properties.state,'confirmed');assert.equal(registered.properties.evidence,'pa_reported');assert.equal((await call('get_task',{taskId:luma.id})).state,'completed');
      const registrationLogs=await call('query_ontology',{query:{type:'EventRegistrationStateLog',where:{processId:registration.id}}});
      assert.deepEqual(registrationLogs.items.map((item:{properties:{newState:string}})=>item.properties.newState),['proposed','authorized','confirmed']);
      assert.equal(registrationLogs.items[2].properties.action,'ExecuteEventRegistration');assert.equal(registrationLogs.items[2].properties.taskId,request.taskId);
      const compactRegistration = await call('execute_ontology', { code: `async ({ query }) => {
        const reservations = await query({ type: 'EventRegistration', where: { id: ${JSON.stringify(registration.id)} }, select: ['state'] });
        const item = reservations.items[0];
        const history = await query({ type: 'EventRegistrationStateLog', from: { object: item.ref, link: 'stateLogs' }, orderBy: [{ property: 'recordedAt', direction: 'asc' }], select: ['newState'] });
        return { state: item.properties.state, history: history.items.map(row => row.properties.newState) };
      }` });
      assert.deepEqual(compactRegistration, { state: 'confirmed', history: ['proposed', 'authorized', 'confirmed'] });
      const processes = await call('ontology_machinery_processes', {});
      assert(processes.items.some((item: { type: string }) => item.type === 'EventTripStateLog'));
      const analysisInput = { type: 'EventRegistrationStateLog', object: registration,
        from: new Date(Date.now() - 3600000).toISOString(), to: new Date().toISOString() };
      const analysis = await call('ontology_machinery_analysis', analysisInput);
      assert.deepEqual(analysis.paths.map((path: { states: string[] }) => path.states), [['proposed', 'authorized', 'confirmed']]);
      assert.equal(analysis.cases[0].timeline.at(-1).taskId, request.taskId);
      const workbenchService = await fetch(url + '/ontology/services/machinery_analysis',
        { method: 'POST', headers, body: JSON.stringify({ ...analysisInput, to: analysis.to }) });
      assert.equal(workbenchService.status, 200);
      assert.deepEqual(await workbenchService.json(), analysis);
      const cases=await call('ontology_save_machinery_cases',{analysis:{...analysisInput,to:analysis.to},
        name:'Synthetic registration cases',requestId:'e2e-machinery-cases'});
      const inputs=await call('ontology_evaluation_cases_from_set',{set:cases.id,parameter:'registration'});
      assert.equal(inputs.total,1);
      assert.deepEqual(inputs.cases[0].inputs.registration,registration);
      const workbenchModule = await fetch(url + '/workbench/machinery.js');
      assert.equal(workbenchModule.status, 200);
      assert.match(await workbenchModule.text(), /renderMachinery/);
      assert.equal((await call('query_ontology',{query:{type:'RideOrder'}})).items.length,0);
      t.diagnostic(JSON.stringify({lumaTask:luma.id,scheduledRegistrationTask:request.taskId,PA:'synthetic Grok/Luma responses',externalMutations:0}));
    } finally {await client.close();}
    t.diagnostic(JSON.stringify({ messageToQuoteMs: quoteElapsed, source: 'synthetic MCP responses', database: 'PostgreSQL', processes: ['Gateway', 'Worker', 'Indexer'] }));
  } finally { await Promise.all([stop(gateway), stop(worker),stop(indexer)]); await f.close(); }
});

test('a killed Worker is replaced and finishes the same batched task and interrupted provider read', { timeout: 60000 }, async () => {
  const f = await fixture(), token = 'inbox-process-token-'.repeat(3), scratch = await mkdtemp(join(tmpdir(), 'eigos-inbox-'));
  const portServer = createServer().listen(0, '127.0.0.1');
  await once(portServer, 'listening');
  const address = portServer.address(); assert(address && typeof address !== 'string');
  await new Promise<void>(resolve => portServer.close(() => resolve()));
  const url = `http://127.0.0.1:${address.port}`;
  const env = { ...process.env, TMPDIR: scratch, DATABASE_URL: process.env.EIGOS_TEST_DATABASE_URL, EIGOS_PG_SCHEMA: f.schema, EIGOS_AUTH_MODE: 'development', EIGOS_DEV_TOKEN: token, PUBLIC_URL: url, PORT: String(address.port) };
  const options = { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] as ['ignore', 'pipe', 'pipe', 'ipc'] };
  const gateway = fork(new URL('../../apps/gateway/main.js', import.meta.url), [], options);
  const interrupted = fork(new URL('./worker.js', import.meta.url), ['--interrupt-source-read'], options);
  let replacement: ChildProcess | undefined;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'A2A-Version': '1.0' };
  const waitFor = async <T>(read: () => Promise<T | undefined>, timeout = 8000) => {
    const deadline = Date.now() + timeout;
    for (;;) {
      const value = await read();
      if (value !== undefined) return value;
      assert(Date.now() < deadline, 'Timed out waiting for inbox process');
      await delay(50);
    }
  };
  const send = async (messageId: string, contextId?: string) => {
    const response = await fetch(url + '/a2a', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: messageId,
      method: 'SendMessage', params: { message: { messageId, contextId, role: 'ROLE_USER', parts: [{ text: messageId }] } } }) });
    const body = await response.json() as { result?: { task?: { id: string; contextId: string }; id?: string; contextId?: string }; error?: unknown };
    assert(!body.error, JSON.stringify(body));
    const task = body.result?.task ?? body.result;
    assert(task?.id && task.contextId, JSON.stringify(body));
    return { id: task.id, contextId: task.contextId };
  };
  let sourceReadStarted = false;
  interrupted.on('message', message => { if (message === 'source-read-started') sourceReadStarted = true; });
  try {
    await waitFor(async () => await fetch(url + '/health').then(response => response.ok).catch(() => false) || undefined);
    const first = await send('从青禾虚构园区到前滩太古里');
    const second = await send('只询价', first.contextId);
    assert.deepEqual(second, first);
    await waitFor(async () => sourceReadStarted || undefined);
    const before = (await f.db.query(`SELECT token FROM ${f.db.schema}.tasks WHERE id=$1 AND state='working'`, [first.id])).rows[0];
    assert(before?.token);
    // Wait until the source read journal is committed, then kill before its response.
    const read = await waitFor(async () => (await f.db.query(`SELECT name,lease_token FROM ${f.db.schema}.source_calls WHERE task_id=$1 AND state='running'`, [first.id])).rows[0]);
    assert.equal(read.lease_token, before.token);
    const exited = once(interrupted, 'exit');
    interrupted.kill('SIGKILL');
    assert.deepEqual(await exited, [null, 'SIGKILL']);
    assert.deepEqual(await send('只询价', first.contextId), first);
    replacement = fork(new URL('./worker.js', import.meta.url), [], options);
    await once(replacement, 'message');
    assert.equal((await f.db.query(`SELECT token FROM ${f.db.schema}.tasks WHERE id=$1 AND lease_until>now()`, [first.id])).rows[0]?.token, before.token);
    const result = await waitFor(async () => {
      const task = await f.tasks.get(principal, first.id);
      if (task.state === 'completed' || task.state === 'failed') return task;
      return undefined;
    }, 40000);
    assert.equal(result.state, 'completed', result.error ?? undefined);
    assert.equal((result.result as { estimates: unknown[] }).estimates.length, 2);
    assert.deepEqual(await send('从青禾虚构园区到前滩太古里'), first);
    assert.deepEqual(await send('只询价', first.contextId), first);
    const rows = (await f.db.query(`SELECT name,state,lease_token FROM ${f.db.schema}.source_calls WHERE task_id=$1`, [first.id])).rows;
    assert(rows.every(row => row.state === 'completed'));
    const retried = rows.find(row => row.name === read.name);
    assert(retried?.lease_token);
    assert.notEqual(retried.lease_token, before.token);
    assert.equal((await f.db.query(`SELECT count(*)::int AS count FROM ${f.db.schema}.tasks`)).rows[0]!.count, 1);
    assert.equal((await f.db.query(`SELECT count(*)::int AS count FROM ${f.db.schema}.task_inbox_events`)).rows[0]!.count, 2);
    assert.equal((await f.db.query(`SELECT count(*)::int AS count FROM ${f.db.schema}.actions`)).rows[0]!.count, 1);
  } finally {
    await Promise.all([stop(gateway), stop(interrupted), replacement && stop(replacement)]);
    await f.close();
    await rm(scratch, { recursive: true, force: true });
  }
});
