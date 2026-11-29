import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, principal } from './fixture.js';
import { PlanningFixtureAgent, planningInput, calendarAnswer } from './planning-fixture.js';
import { Scenarios, initializeScenarioLifecycle } from '../packages/runtime/scenarios.js';
import { initializeActionUndo } from '../packages/runtime/action-journal.js';
import { scenarioObjectType } from '../packages/ontology/scenario-definition.js';
import { scenarioMetadataRead, scenarioMetadataQuery } from '../packages/runtime/scenario-metadata.js';
import { Objects } from '../packages/runtime/objects.js';
import { latestCommit } from '../packages/runtime/change-feed.js';
import { Access, businessGrants, setGrants } from '../packages/runtime/access.js';
import { PARequests } from '../packages/runtime/pa.js';
import { OntologyClient, OntologyHttpError } from '../packages/sdk/client.js';
import type { ObjectRef } from '../packages/ontology/schema.js';
import { createCapabilities } from '../packages/capabilities/index.js';
import { Effects, type EffectHandler } from '../packages/runtime/effects.js';
import { Actions } from '../packages/runtime/actions.js';
import { OntologyAgent } from '../packages/runtime/agent.js';
import { Worker } from '../apps/worker/worker.js';

async function lifecycleFixture(driver=new PlanningFixtureAgent()){
  const f=await fixture(driver);
  await initializeScenarioLifecycle(f.db);await initializeActionUndo(f.db);
  const document=structuredClone(f.model.document);
  if(!document.objectTypes.some(type=>type.apiName==='OntologyScenario'))document.objectTypes.push(scenarioObjectType);
  const model=await f.metadata.publish(document,f.capabilities,f.publisher);
  await setGrants(f.db,principal.owner,businessGrants(model));
  const access=await Access.load(f.db,principal);
  return {...f,model,access,scenarios:new Scenarios(f.db)};
}

test('open persisted Scenarios follow compatible live changes and stop at a conflict until an explicit rebase', async () => {
  const f = await lifecycleFixture();
  try {
    const document = structuredClone(f.model.document);
    document.objectTypes.find(type => type.apiName === 'Route')!.properties.distance = { description: 'Synthetic distance', schema: { type: 'number' }, required: false };
    const model = await f.metadata.publish(document, f.capabilities, f.publisher);
    await setGrants(f.db, principal.owner, businessGrants(model));
    const access = () => Access.load(f.db, principal);
    const live = new Objects(f.db, model, await access());
    const route = { type: 'Route', id: 'synced-route' }, other = { type: 'Route', id: 'unrelated-route' };
    await live.create(route, { id: route.id, name: 'Before', distance: 1 });
    await live.create(other, { id: other.id, name: 'Unrelated', distance: 1 });
    const scene = await f.scenarios.create(await access(), model, { requestId: 'auto-sync', name: 'Synced proposal' });
    const draft = new Objects(f.db, await f.scenarios.view(await access(), model, scene.id), await access());
    await draft.edit(route, 1, { name: 'Proposed' });
    const state = async () => (await f.db.query<{ revision: string; sync_state: string; sync_error: string | null; sync_position: string }>(
      `SELECT revision::text, sync_state, sync_error, sync_position::text FROM ${f.db.schema}.scenarios WHERE id=$1`, [scene.id])).rows[0]!;
    const sync = async () => { await f.db.query(`UPDATE ${f.db.schema}.scenarios SET synced_at=NULL WHERE id=$1`, [scene.id]); return f.scenarios.syncOne(f.metadata); };
    const read = async () => (await new Objects(f.db, await f.scenarios.view(await access(), model, scene.id), await access()).read(route)).properties;
    // A commit that does not touch the Scenario's objects only advances its position.
    const staged = await state();
    await live.edit(other, 1, { distance: 2 });
    assert.equal(await sync(), true);
    assert.equal((await state()).revision, staged.revision);
    assert.equal((await state()).sync_position, await latestCommit(f.db, principal.owner, f.db.pool));
    // A compatible live change to a staged object is brought into the Scenario, which keeps its own edit.
    await live.edit(route, 1, { distance: 5 });
    assert.equal(await sync(), true);
    assert.deepEqual({ name: (await read()).name, distance: (await read()).distance }, { name: 'Proposed', distance: 5 });
    assert.equal((await state()).sync_state, 'current');
    assert.equal(Number((await state()).revision), Number(staged.revision) + 1);
    // A live change to the field the Scenario edited conflicts: sync stops and records why, until an explicit rebase.
    await live.edit(route, 2, { name: 'Live rename' });
    assert.equal(await sync(), true);
    const stopped = await state();
    assert.equal(stopped.sync_state, 'conflict');
    assert.match(stopped.sync_error ?? '', /same property/);
    assert.equal((await read()).name, 'Proposed');
    assert.equal(await sync(), false, 'a conflicted Scenario is not synced again');
    // The author takes the live value for that field; an explicit rebase then succeeds and resumes automatic sync.
    const author = new Objects(f.db, await f.scenarios.view(await access(), model, scene.id), await access());
    await author.edit(route, (await author.read(route)).revision, { name: 'Live rename' });
    const current = await f.scenarios.inspect(await access(), model, scene.id);
    await f.scenarios.rebase(await access(), model, scene.id, current.revision);
    assert.equal((await state()).sync_state, 'current');
    assert.equal((await read()).name, 'Live rename');
  } finally { await f.close(); }
});

test('a Scenario created before automatic sync joins it at its first explicit rebase', async () => {
  const f = await lifecycleFixture();
  try {
    const document = structuredClone(f.model.document);
    document.objectTypes.find(type => type.apiName === 'Route')!.properties.distance = { description: 'Synthetic distance', schema: { type: 'number' }, required: false };
    const model = await f.metadata.publish(document, f.capabilities, f.publisher);
    await setGrants(f.db, principal.owner, businessGrants(model));
    const access = () => Access.load(f.db, principal);
    const live = new Objects(f.db, model, await access());
    const route = { type: 'Route', id: 'legacy-route' };
    await live.create(route, { id: route.id, name: 'Before', distance: 1 });
    const scene = await f.scenarios.create(await access(), model, { requestId: 'legacy-sync', name: 'Legacy proposal' });
    await new Objects(f.db, await f.scenarios.view(await access(), model, scene.id), await access()).edit(route, 1, { name: 'Proposed' });
    // As stored before automatic sync: no creator and no position.
    await f.db.query(`UPDATE ${f.db.schema}.scenarios SET principal=NULL, sync_position=NULL WHERE id=$1`, [scene.id]);
    const sync = async () => { await f.db.query(`UPDATE ${f.db.schema}.scenarios SET synced_at=NULL WHERE id=$1`, [scene.id]); return f.scenarios.syncOne(f.metadata); };
    const read = async () => (await new Objects(f.db, await f.scenarios.view(await access(), model, scene.id), await access()).read(route)).properties;
    await live.edit(route, 1, { distance: 5 });
    assert.equal(await sync(), false, 'a Scenario without a creator is not synced');
    assert.equal((await read()).distance, 1);
    await f.scenarios.rebase(await access(), model, scene.id, (await f.scenarios.inspect(await access(), model, scene.id)).revision);
    const recorded = (await f.db.query<{ principal: { owner: string } | null }>(`SELECT principal FROM ${f.db.schema}.scenarios WHERE id=$1`, [scene.id])).rows[0]!;
    assert.equal(recorded.principal?.owner, principal.owner);
    assert.deepEqual({ name: (await read()).name, distance: (await read()).distance }, { name: 'Proposed', distance: 5 });
    // From then on it follows compatible live changes like any other.
    await live.edit(route, 2, { distance: 7 });
    assert.equal(await sync(), true);
    assert.equal((await read()).distance, 7);
  } finally { await f.close(); }
});

test('temporary scenarios are bound to owned sessions and close and TTL cleanup remove their deltas',async()=>{
  const f=await lifecycleFixture();try{
    const session=await f.scenarios.openSession(f.access),scene=await f.scenarios.create(f.access,f.model,{requestId:'temporary',name:'Temporary',kind:'temporary',sessionId:session.id});
    const view=await f.scenarios.view(f.access,f.model,scene.id);
    await new Objects(f.db,view,f.access).create({type:'Route',id:'temporary-route'},{id:'temporary-route',name:'Private draft'});
    await assert.rejects(f.scenarios.create(await Access.load(f.db,{...principal,owner:'another'}),f.model,{requestId:'other',name:'Other',kind:'temporary',sessionId:session.id}),/Permission|session/);
    await f.scenarios.closeSession(f.access,session.id);await f.scenarios.closeSession(f.access,session.id);
    await assert.rejects(f.scenarios.view(f.access,f.model,scene.id),/unavailable/);
    assert.equal((await f.db.query(`SELECT count(*)::int n FROM ${f.db.schema}.scenario_objects WHERE scenario_id=$1`,[scene.id])).rows[0]!.n,0);
    const expiring=await f.scenarios.create(f.access,f.model,{requestId:'expiry',name:'Expired'});
    await f.db.query(`UPDATE ${f.db.schema}.scenarios SET expires_at=now()-interval '1 second' WHERE id=$1`,[expiring.id]);
    assert.equal((await f.scenarios.cleanup()).deleted,1);
  }finally{await f.close();}
});

test('persisted scenario metadata can be shared and revoked without sharing private proposal data',async()=>{
  const f=await lifecycleFixture();try{
    const scene=await f.scenarios.create(f.access,f.model,{requestId:'shared',name:'Shared proposal',description:'Compare alternatives'});
    await setGrants(f.db,'reader',businessGrants(f.model));
    const peer=await Access.load(f.db,{...principal,owner:'reader'}),peerGraph=new Objects(f.db,f.model,peer);
    assert.equal((await scenarioMetadataQuery(peerGraph,{type:'OntologyScenario'})).items.length,0);
    const shared=await f.scenarios.share(f.access,f.model,scene.id,1,['reader']);
    const metadata=await scenarioMetadataRead(peerGraph,{type:'OntologyScenario',id:scene.id});
    assert.equal(metadata.properties.description,'Compare alternatives');
    assert.equal((await scenarioMetadataQuery(peerGraph,{type:'OntologyScenario',where:{name:'Shared proposal'}})).items.length,1);
    await assert.rejects(f.scenarios.view(peer,f.model,scene.id),/unavailable/);
    await f.scenarios.share(f.access,f.model,scene.id,shared.revision,[]);
    await assert.rejects(scenarioMetadataRead(peerGraph,{type:'OntologyScenario',id:scene.id}),/unavailable/);
  }finally{await f.close();}
});

test('persisted Scenario objects are linkable through Actions and shared readers retain local relationships until revocation',async()=>{
  const f=await lifecycleFixture();try{
    const document=structuredClone(f.model.document);
    document.linkTypes.push({apiName:'RouteScenario',description:'Route planning alternatives',from:{type:'Route',name:'scenarios',cardinality:'many'},to:{type:'OntologyScenario',name:'routes',cardinality:'many'}});
    const object={type:'object',properties:{type:{type:'string'},id:{type:'string'}},required:['type','id'],additionalProperties:false};
    document.actionTypes.push({apiName:'LinkRouteScenario',description:'Attach a route to a persisted scenario',parameters:{type:'object',properties:{route:object,scenario:object},required:['route','scenario'],additionalProperties:false},objectParameters:{route:'Route',scenario:'OntologyScenario'},submissionCriteria:[],rules:[{op:'addLink',link:'RouteScenario',from:{type:'Route',id:{parameter:'route',path:['id']}},to:{type:'OntologyScenario',id:{parameter:'scenario',path:['id']}}}],result:{type:'Route',id:{parameter:'route',path:['id']}}});
    const model=await f.metadata.publish(document,f.capabilities,f.publisher);
    await setGrants(f.db,principal.owner,businessGrants(model));await setGrants(f.db,'reader',businessGrants(model));
    const access=await Access.load(f.db,principal),graph=new Objects(f.db,model,access),route={type:'Route',id:'linked-route'};
    await graph.create(route,{id:route.id,name:'Linked route'});
    const scene=await f.scenarios.create(access,model,{requestId:'linked-scenario',name:'Linked scenario'}),scenario={type:'OntologyScenario',id:String(scene.id)};
    await f.db.query(`DELETE FROM ${f.db.schema}.objects WHERE projection=$1 AND type='OntologyScenario' AND id=$2`,[model.projection,scene.id]);
    await initializeScenarioLifecycle(f.db);
    await f.capabilities.actions.apply(access,model,'LinkRouteScenario',{route,scenario},'link-scenario');
    assert.equal((await graph.follow(route,'scenarios'))[0]!.ref.id,scene.id);
    assert.equal((await scenarioMetadataQuery(graph,{type:'OntologyScenario',from:{object:route,link:'scenarios'}})).items[0]!.ref.id,scene.id);
    assert.equal((await graph.follow(scenario,'routes'))[0]!.ref.id,route.id);
    const proposal=await f.scenarios.view(access,model,scene.id);
    await new Objects(f.db,proposal,access).edit(route,1,{name:'Candidate route'});
    const revision=(await f.scenarios.inspect(access,model,scene.id)).revision;
    assert.equal((await graph.follow(route,'scenarios'))[0]!.revision,revision);
    const shared=await f.scenarios.share(access,model,scene.id,revision,['reader']);
    const peer=await Access.load(f.db,{...principal,owner:'reader'}),peerGraph=new Objects(f.db,model,peer),peerRoute={type:'Route',id:'reader-route'};
    await peerGraph.create(peerRoute,{id:peerRoute.id,name:'Reader route'});
    await f.capabilities.actions.apply(peer,model,'LinkRouteScenario',{route:peerRoute,scenario},'reader-link');
    assert.equal((await peerGraph.follow(peerRoute,'scenarios'))[0]!.properties.owner,principal.owner);
    const changed=await f.scenarios.share(access,model,scene.id,shared.revision,[]);
    assert.equal((await peerGraph.follow(peerRoute,'scenarios')).length,0);
    assert.equal((await graph.follow(route,'scenarios'))[0]!.revision,changed.revision);
    await f.scenarios.discard(access,model,scene.id,changed.revision);
    assert.equal((await graph.follow(route,'scenarios'))[0]!.properties.state,'discarded');
    await f.db.query(`UPDATE ${f.db.schema}.scenarios SET expires_at=now()-interval '1 second' WHERE id=$1`,[scene.id]);
    await f.scenarios.cleanup();
    assert.equal((await graph.follow(route,'scenarios')).length,0);
    assert.equal((await f.db.query(`SELECT count(*)::int n FROM ${f.db.schema}.objects WHERE type='OntologyScenario' AND id=$1`,[scene.id])).rows[0]!.n,0);
  }finally{await f.close();}
});

test('definitions without Scenario metadata continue creating isolated scenarios',async()=>{
  const f=await lifecycleFixture();try{
    const document=structuredClone(f.model.document);document.objectTypes=document.objectTypes.filter(type=>type.apiName!=='OntologyScenario');
    document.linkTypes=document.linkTypes.filter(link=>link.from.type!=='OntologyScenario'&&link.to.type!=='OntologyScenario');
    document.actionTypes=document.actionTypes.filter(action=>!action.rules?.some(rule=>rule.op==='reviewScenario'));
  for(const group of document.typeGroups??[])group.objectTypes=group.objectTypes.filter(type=>type!=='OntologyScenario');
    const model=await f.metadata.publish(document,f.capabilities,f.publisher);
    await setGrants(f.db,principal.owner,businessGrants(model));const access=await Access.load(f.db,principal);
    const scene=await f.scenarios.create(access,model,{requestId:'legacy-definition',name:'Legacy definition'});
    const view=await f.scenarios.view(access,model,scene.id);
    await new Objects(f.db,view,access).create({type:'Route',id:'legacy-scenario-route'},{id:'legacy-scenario-route',name:'Legacy route'});
    assert.equal((await f.scenarios.inspect(access,model,scene.id)).objects.length,1);
    assert.equal((await f.db.query(`SELECT count(*)::int n FROM ${f.db.schema}.objects WHERE projection=$1 AND type='OntologyScenario'`,[model.projection])).rows[0]!.n,0);
  }finally{await f.close();}
});

test('merged surviving read dependencies transfer to live rows and retain current row authorization',async()=>{
  const f=await lifecycleFixture();try{
    await f.db.query(`INSERT INTO ${f.db.schema}.object_policies(ontology,type,policy) VALUES('Eigos','Route',$1)`,[{read:{all:[],any:[{op:'equals',property:'name',value:'before'},{op:'equals',property:'name',value:'after'}]},properties:{}}]);
    const access=await Access.load(f.db,principal),live=new Objects(f.db,f.model,access),ref={type:'Route',id:'merged-dependency'};
    await live.create(ref,{id:ref.id,name:'before'});
    const scene=await f.scenarios.create(access,f.model,{requestId:'dependencies',name:'Dependencies'}),view=await f.scenarios.view(access,f.model,scene.id);
    const draft=new Objects(f.db,view,access);await draft.edit(ref,1,{name:'after'});await draft.read(ref);
    const requirements=access.dataRequirements(),row=requirements.find(item=>item.row&&item.row.scenario===scene.id&&item.row.id===ref.id)!;
    assert(row);const inspected=await f.scenarios.inspect(access,f.model,scene.id);
    await f.db.transaction(client=>f.scenarios.mergeInto(new Objects(f.db,f.model,access,client),scene.id,inspected.revision,{objects:['Route'],links:[]}));
    const original=access.dataRequirements(),ordinal=original.findIndex(item=>item.row&&item.row.scenario===scene.id&&item.row.id===ref.id);
    const transferred=await access.finalDataRequirements();
    const liveRequirement=transferred[ordinal]!;
    assert.equal(liveRequirement.row!.scenario,undefined);assert.deepEqual(liveRequirement.row!.fields,original[ordinal]!.row!.fields);
    assert(access.dataRequirements().some(item=>item.row?.scenario===scene.id));
    assert.equal(await access.canReturn(transferred),true);
    await f.db.query(`UPDATE ${f.db.schema}.objects SET properties=jsonb_set(properties,'{name}','"denied"') WHERE projection=$1 AND owner=$2 AND type='Route' AND id=$3`,[f.model.projection,principal.owner,ref.id]);
    assert.equal(await access.canReturn(transferred),false);
  }finally{await f.close();}
});

test('rolled back merges and deleted inputs retain their scenario read dependency',async()=>{
  const f=await lifecycleFixture();try{
    const access=await Access.load(f.db,principal),live=new Objects(f.db,f.model,access),ref={type:'Route',id:'rollback-dependency'};
    await live.create(ref,{id:ref.id,name:'before'});
    const scene=await f.scenarios.create(access,f.model,{requestId:'rollback-reads',name:'Rollback reads'}),view=await f.scenarios.view(access,f.model,scene.id),draft=new Objects(f.db,view,access);
    await draft.edit(ref,1,{name:'after'});await draft.read(ref);
    const inspected=await f.scenarios.inspect(access,f.model,scene.id);
    await assert.rejects(f.db.transaction(async client=>{await f.scenarios.mergeInto(new Objects(f.db,f.model,access,client),scene.id,inspected.revision,{objects:['Route'],links:[]});throw new Error('rollback merge');}),/rollback merge/);
    assert((await access.finalDataRequirements()).some(item=>item.row?.scenario===scene.id));
    await draft.remove(ref,2);const deletion=await f.scenarios.inspect(access,f.model,scene.id);
    await f.db.transaction(client=>f.scenarios.mergeInto(new Objects(f.db,f.model,access,client),scene.id,deletion.revision,{objects:['Route'],links:[]}));
    await new Objects(f.db,f.model,await Access.load(f.db,principal)).create(ref,{id:ref.id,name:'replacement'});
    const requirements=await access.finalDataRequirements();
    assert(requirements.some(item=>item.row&&item.row.scenario===scene.id&&item.row.id===ref.id));
    assert.equal(await access.canReturn(requirements),false);
  }finally{await f.close();}
});

test('Agent completes a generic merge with live permissions and effect delivery retains the same dependencies',async()=>{
  const route={type:'Route',id:'agent-merged-route'};
  class MergeDriver extends PlanningFixtureAgent {
    override async run(_prompt:string,tools:Parameters<PlanningFixtureAgent['run']>[1]){
      const scenario=await tools.get('create_scenario')!.invoke({requestId:'agent-merge',name:'Agent merge'}) as {id:string};
      await tools.get('apply_action')!.invoke({scenarioId:scenario.id,action:'StageRouteName',input:{route,revision:1,name:'after'}});
      const inspected=await tools.get('inspect_scenario')!.invoke({scenarioId:scenario.id}) as {revision:number};
      await tools.get('complete_with_action')!.invoke({action:{interface:{type:'MergeableRoute',object:route,action:'merge'},input:{route,scenarioId:scenario.id,revision:inspected.revision}},read:{function:'readMergedRoute',resultParameter:'route'}});
    }
  }
  const f=await lifecycleFixture();let worker:Worker|undefined;try{
    const object={type:'object',properties:{type:{type:'string'},id:{type:'string'}},required:['type','id'],additionalProperties:false};
    const parameters={type:'object',properties:{route:object,scenarioId:{type:'string'},revision:{type:'integer'}},required:['route','scenarioId','revision'],additionalProperties:false};
    const readFunction={apiName:'readMergedRoute',description:'Read the committed route',version:'1',parameters:{type:'object',properties:{route:object},required:['route'],additionalProperties:false},returns:{type:'object',properties:{name:{type:'string'}},required:['name'],additionalProperties:false}};
    let delivered=0;
    const handlers=new Map<string,EffectHandler>([['RecordMerge',async()=>{delivered++;}]]);
    const capabilities=createCapabilities(f.db,f.source,{effects:handlers,functions:[{definition:readFunction,implementationId:'read-merged-route-v1',handler:async(input,context)=>({name:(await context.objects.read(input.route as ObjectRef)).properties.name})}]});
    const document=structuredClone(f.model.document);
    document.functionTypes.push(readFunction);
    document.interfaceTypes.push({apiName:'MergeableRoute',description:'Merge a reviewed route proposal',properties:{},optionalProperties:[],links:{},actions:{merge:{parameters,objectParameters:{route:'Route'},required:true}}});
    document.objectTypes.find(type=>type.apiName==='Route')!.interfaces.MergeableRoute={properties:{},links:{},actions:{merge:{action:'MergeProposedRoute',parameters:{route:'route',scenarioId:'scenarioId',revision:'revision'}}}};
    document.actionTypes.push({apiName:'StageRouteName',description:'Stage route name',parameters:{type:'object',properties:{route:object,revision:{type:'integer'},name:{type:'string'}},required:['route','revision','name'],additionalProperties:false},objectParameters:{route:'Route'},submissionCriteria:[],rules:[{op:'editObject',object:{parameter:'route'},expectedRevision:{parameter:'revision'},properties:{name:{parameter:'name'}}}],result:{type:'Route',id:{parameter:'route',path:['id']}}});
    document.actionTypes.push({apiName:'MergeProposedRoute',description:'Merge reviewed changes',parameters,objectParameters:{route:'Route'},submissionCriteria:[],rules:[{op:'applyScenario',scenario:{parameter:'scenarioId'},expectedRevision:{parameter:'revision'},objectTypes:['Route'],linkTypes:[]}],result:{type:'Route',id:{parameter:'route',path:['id']}},effects:[{name:'Merged',handler:'RecordMerge',payload:{route:{parameter:'route'}}}]});
    const model=await f.metadata.publish(document,capabilities,f.publisher);
    await setGrants(f.db,principal.owner,businessGrants(model));
    await f.db.query(`INSERT INTO ${f.db.schema}.object_policies(ontology,type,policy) VALUES('Eigos','Route',$1)`,[{read:{all:[],any:[{op:'equals',property:'name',value:'before'},{op:'equals',property:'name',value:'after'}]},properties:{}}]);
    const access=await Access.load(f.db,principal);await new Objects(f.db,model,access).create(route,{id:route.id,name:'before'});
    const agent=new OntologyAgent(f.db,f.metadata,f.tasks,capabilities,new MergeDriver());worker=new Worker(f.tasks,agent);
    const task=await f.tasks.submit(principal,{requestId:'merge-task',message:'Merge the reviewed route proposal and return the live name'});
    await worker.runOne();
    const completed=await f.tasks.get(principal,task.id);assert.equal(completed.state,'completed',JSON.stringify(completed));
    const result=completed.result as {name:string;execution:{steps:{tool:string;outcome:string}[]}};
    assert.equal(result.name,'after');assert(result.execution.steps.some(step=>step.tool==='apply_action'&&step.outcome==='completed'));
    assert(completed.result_permissions!.some(requirement=>requirement.row?.id===route.id));
    assert(completed.result_permissions!.every(requirement=>!requirement.row?.scenario));
    const effects=new Effects(f.db,handlers);await effects.runOne();assert.equal(delivered,1);
    await f.db.query(`UPDATE ${f.db.schema}.objects SET properties=jsonb_set(properties,'{name}','"denied"') WHERE projection=$1 AND owner=$2 AND type='Route' AND id=$3`,[model.projection,principal.owner,route.id]);
    assert.equal((await f.tasks.get(principal,task.id)).result,null);
  }finally{worker?.stop();await f.close();}
});

test('generic Scenario merge rechecks staged Action submission criteria against current related objects', async () => {
  const f = await lifecycleFixture();
  try {
    const text = { type: 'string' };
    const object = { type: 'object', properties: { type: text, id: text }, required: ['type', 'id'], additionalProperties: false };
    const parameters = (properties: Record<string, unknown>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
    const condition = {
      apiName: 'RequestStillOpen', description: 'Confirm that the linked request is still open', version: '1',
      parameters: parameters({ request: object }), returns: { type: 'boolean' }, dependencies: { objectTypes: ['RideRequest'] },
    };
    const document = structuredClone(f.model.document);
    document.functionTypes.push(condition);
    const result = { type: 'Route', id: { parameter: 'route', path: ['id'] } };
    document.actionTypes.push({
      apiName: 'StageOpenRoute', description: 'Update the route for an open request',
      parameters: parameters({ route: object, request: object, revision: { type: 'integer' } }),
      objectParameters: { route: 'Route', request: 'RideRequest' },
      submissionCriteria: [{ function: condition.apiName, arguments: { request: { parameter: 'request' } } }],
      rules: [{ op: 'editObject', object: { parameter: 'route' }, expectedRevision: { parameter: 'revision' }, properties: { name: { literal: 'Proposed name' } } }],
      result,
    }, {
      apiName: 'MergeOpenRoute', description: 'Merge reviewed route edits',
      parameters: parameters({ route: object, scenarioId: text, revision: { type: 'integer' } }),
      objectParameters: { route: 'Route' }, submissionCriteria: [],
      rules: [{ op: 'applyScenario', scenario: { parameter: 'scenarioId' }, expectedRevision: { parameter: 'revision' }, objectTypes: ['Route'], linkTypes: [] }],
      result,
    });
    const capabilities = createCapabilities(f.db, f.source, {
      functions: [{
        definition: condition, implementationId: 'request-still-open-1',
        handler: async (input, context) => (await context.objects.read(input.request as ObjectRef)).properties.status === 'requested',
      }],
    });
    const model = await f.metadata.publish(document, capabilities, f.publisher);
    await setGrants(f.db, principal.owner, businessGrants(model));
    const access = () => Access.load(f.db, principal);
    const live = new Objects(f.db, model, await access());
    const route = { type: 'Route', id: 'route-with-prerequisite' }, request = { type: 'RideRequest', id: 'request-prerequisite' };
    await live.create(route, { id: route.id, name: 'Before' });
    await live.create(request, { id: request.id, name: 'Before', status: 'requested', requestedAt: new Date().toISOString() });
    const scene = await f.scenarios.create(await access(), model, { requestId: 'guarded', name: 'Guarded proposal' });
    const view = await f.scenarios.view(await access(), model, scene.id);
    await capabilities.actions.apply(await access(), view, 'StageOpenRoute', { route, request, revision: 1 }, 'stage-open-route');
    const inspected = await f.scenarios.inspect(await access(), model, scene.id);
    const merge = async () => capabilities.actions.apply(await access(), model, 'MergeOpenRoute', { route, scenarioId: scene.id, revision: inspected.revision }, 'merge-open-route');
    await live.edit(request, 1, { status: 'quoted' });
    await assert.rejects(merge(), /submission criteria/);
    assert.equal((await live.read(route)).properties.name, 'Before');
    assert.equal((await f.scenarios.inspect(await access(), model, scene.id)).state, 'open');
    await live.edit(request, 2, { status: 'requested' });
    await merge();
    assert.equal((await live.read(route)).properties.name, 'Proposed name');
  } finally { await f.close(); }
});

test('submission criteria apply in the execution context they name, and a merge rechecks live criteria', async () => {
  const f = await lifecycleFixture();
  try {
    const text = { type: 'string' };
    const object = { type: 'object', properties: { type: text, id: text }, required: ['type', 'id'], additionalProperties: false };
    const parameters = (properties: Record<string, unknown>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
    const condition = {
      apiName: 'RequestIsOpen', description: 'Confirm that the request is open', version: '1',
      parameters: parameters({ request: object }), returns: { type: 'boolean' }, dependencies: { objectTypes: ['RideRequest'] },
    };
    const document = structuredClone(f.model.document);
    document.functionTypes.push(condition);
    const result = { type: 'Route', id: { parameter: 'route', path: ['id'] } };
    const stage = (apiName: string, executionContext: 'live' | 'scenario', name: string) => ({
      apiName, description: `Rename a route when the request is open in the ${executionContext} context`,
      parameters: parameters({ route: object, request: object, revision: { type: 'integer' } }),
      objectParameters: { route: 'Route', request: 'RideRequest' },
      submissionCriteria: [{ function: condition.apiName, arguments: { request: { parameter: 'request' } }, executionContext, message: `The request must be open (${executionContext})` }],
      rules: [{ op: 'editObject', object: { parameter: 'route' }, expectedRevision: { parameter: 'revision' }, properties: { name: { literal: name } } }],
      result,
    });
    document.actionTypes.push(stage('RenameWhenLiveOpen', 'live', 'Renamed live-checked') as never, stage('RenameWhenProposedOpen', 'scenario', 'Renamed scenario-checked') as never, {
      apiName: 'MergeRenamedRoute', description: 'Merge reviewed route renames',
      parameters: parameters({ route: object, scenarioId: text, revision: { type: 'integer' } }),
      objectParameters: { route: 'Route' }, submissionCriteria: [],
      rules: [{ op: 'applyScenario', scenario: { parameter: 'scenarioId' }, expectedRevision: { parameter: 'revision' }, objectTypes: ['Route'], linkTypes: [] }],
      result,
    } as never);
    const capabilities = createCapabilities(f.db, f.source, { functions: [{ definition: condition, implementationId: 'request-is-open-1',
      handler: async (input, context) => (await context.objects.read(input.request as ObjectRef)).properties.status === 'requested' }] });
    const model = await f.metadata.publish(document, capabilities, f.publisher);
    await setGrants(f.db, principal.owner, businessGrants(model));
    const access = () => Access.load(f.db, principal);
    const live = new Objects(f.db, model, await access());
    const route = { type: 'Route', id: 'route-in-context' }, request = { type: 'RideRequest', id: 'request-in-context' };
    await live.create(route, { id: route.id, name: 'Before' });
    await live.create(request, { id: request.id, name: 'Before', status: 'quoted', requestedAt: new Date().toISOString() });
    const scene = await f.scenarios.create(await access(), model, { requestId: 'contexts', name: 'Execution contexts' });
    const view = await f.scenarios.view(await access(), model, scene.id);
    // The request is not open. A live criterion does not apply in the Scenario, and a Scenario criterion does not apply live.
    await capabilities.actions.apply(await access(), view, 'RenameWhenLiveOpen', { route, request, revision: 1 }, 'scenario-live-checked');
    await assert.rejects(capabilities.actions.apply(await access(), model, 'RenameWhenLiveOpen', { route, request, revision: 1 }, 'live-live-checked'), /must be open \(live\)/);
    await assert.rejects(capabilities.actions.apply(await access(), view, 'RenameWhenProposedOpen', { route, request, revision: 2 }, 'scenario-scenario-checked'), /must be open \(scenario\)/);
    // Merging replays the Scenario's Actions on the live data, where their live criteria apply again.
    const inspected = await f.scenarios.inspect(await access(), model, scene.id);
    const merge = async () => capabilities.actions.apply(await access(), model, 'MergeRenamedRoute', { route, scenarioId: scene.id, revision: inspected.revision }, 'merge-renamed-route');
    await assert.rejects(merge(), /submission criteria|must be open/);
    assert.equal((await live.read(route)).properties.name, 'Before');
    await live.edit(request, 1, { status: 'requested' });
    await merge();
    assert.equal((await live.read(route)).properties.name, 'Renamed live-checked');
    // The Scenario criterion does not stop the Action on live data.
    await capabilities.actions.apply(await access(), model, 'RenameWhenProposedOpen', { route, request, revision: 2 }, 'live-scenario-checked');
    assert.equal((await live.read(route)).properties.name, 'Renamed scenario-checked');
  } finally { await f.close(); }
});

test('Scenario replay uses ordered draft objects and links, rechecks live data and preserves the reviewed rebased delta', async () => {
  const f = await lifecycleFixture();
  try {
    const text = { type: 'string' };
    const refSchema = { type: 'object', properties: { type: text, id: text }, required: ['type', 'id'], additionalProperties: false };
    const parameters = (properties: Record<string, unknown>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
    const ref = (type: string, parameter: string) => ({ type, id: { parameter, path: ['id'] } });
    const routeResult = ref('Route', 'route'), requestResult = ref('RideRequest', 'request');
    const condition = {
      apiName: 'CanRenameThroughDraftRequest', description: 'Confirm live and proposed approvals for a route rename', version: '1',
      parameters: parameters({ route: refSchema, request: refSchema, gate: refSchema }), returns: { type: 'boolean' },
      dependencies: { objectTypes: ['Route', 'RideRequest'], linkTypes: ['RequestRoute'] },
    };
    const finish = {
      apiName: 'finishDraftPrerequisite', description: 'Close the selected draft request', version: '1',
      parameters: parameters({ request: refSchema }), returns: refSchema, edits: true,
      dependencies: { objectTypes: ['RideRequest'] },
    };
    const document = structuredClone(f.model.document);
    document.objectTypes.find(type => type.apiName === 'Route')!.properties.memo =
      { description: 'Independent route note', schema: text, required: false };
    document.functionTypes.push(condition, finish);
    document.actionTypes.push({
      apiName: 'CreateDraftPrerequisite', description: 'Stage a pending request and link it to its route',
      parameters: parameters({ route: refSchema, id: text, requestedAt: text }), objectParameters: { route: 'Route' }, submissionCriteria: [],
      rules: [
        { op: 'createObject', object: { type: 'RideRequest', id: { parameter: 'id' } },
          properties: { id: { parameter: 'id' }, name: { literal: 'Draft prerequisite' }, status: { literal: 'requested' }, requestedAt: { parameter: 'requestedAt' } } },
        { op: 'addLink', link: 'RequestRoute', from: { type: 'RideRequest', id: { parameter: 'id' } }, to: routeResult },
      ],
      result: { type: 'RideRequest', id: { parameter: 'id' } },
    }, {
      apiName: 'RenameThroughDraftPrerequisite', description: 'Rename a route using its still open draft prerequisite',
      parameters: parameters({ route: refSchema, request: refSchema, gate: refSchema, revision: { type: 'integer' } }),
      objectParameters: { route: 'Route', request: 'RideRequest', gate: 'RideRequest' },
      submissionCriteria: [{ function: condition.apiName, arguments: { route: { parameter: 'route' }, request: { parameter: 'request' }, gate: { parameter: 'gate' } } }],
      rules: [{ op: 'editObject', object: { parameter: 'route' }, expectedRevision: { parameter: 'revision' }, properties: { name: { literal: 'Reviewed name' } } }],
      result: routeResult,
    }, {
      apiName: 'FinishDraftPrerequisite', description: 'Close the draft request after the rename',
      parameters: finish.parameters, objectParameters: { request: 'RideRequest' }, submissionCriteria: [], function: finish.apiName,
    }, {
      apiName: 'MergeReviewedRoute', description: 'Commit the reviewed route plan',
      parameters: parameters({ route: refSchema, scenarioId: text, revision: { type: 'integer' } }),
      objectParameters: { route: 'Route' }, submissionCriteria: [],
      rules: [{ op: 'applyScenario', scenario: { parameter: 'scenarioId' }, expectedRevision: { parameter: 'revision' }, objectTypes: ['Route','RideRequest'], linkTypes: ['RequestRoute'] }],
      result: routeResult,
    });
    let prepared = 0;
    const capabilities = createCapabilities(f.db, f.source, {
      functions: [
        { definition: condition, implementationId: 'draft-prerequisite-condition-1', handler: async (input, context) => {
          const request = input.request as ObjectRef, gate = input.gate as ObjectRef, route = input.route as ObjectRef;
          return (await context.objects.read(request)).properties.status === 'requested' &&
            (await context.objects.read(gate)).properties.status === 'requested' &&
            (await context.objects.follow(request, 'route'))[0]?.ref.id === route.id;
        } },
        { definition: finish, implementationId: 'finish-draft-prerequisite-1', handler: async (input, context) => {
          prepared++;
          const request = input.request as ObjectRef;
          return context.edit!(request, async graph => {
            await graph.edit(request, (await graph.read(request)).revision, { status: 'quoted' });
          });
        } },
      ],
    });
    const model = await f.metadata.publish(document, capabilities, f.publisher);
    await setGrants(f.db, principal.owner, businessGrants(model));
    await setGrants(f.db, 'route-reviewer', businessGrants(model));
    const access = () => Access.load(f.db, principal);
    const reviewer = () => Access.load(f.db, { ...principal, owner: 'route-reviewer' });
    const live = new Objects(f.db, model, await access());
    const route = { type: 'Route', id: 'prefix-route' }, request = { type: 'RideRequest', id: 'prefix-draft-request' };
    const gate = { type: 'RideRequest', id: 'prefix-live-gate' }, requestedAt = new Date().toISOString();
    await live.create(route, { id: route.id, name: 'Original name' });
    await live.create(gate, { id: gate.id, name: 'Open gate', status: 'requested', requestedAt });
    const propose = async (request: ObjectRef) => {
      const scene = await f.scenarios.create(await access(), model, { requestId: request.id, name: 'Ordered proposal' });
      const view = await f.scenarios.view(await access(), model, scene.id);
      const apply = (action: string, input: Record<string, unknown>, requestId: string) =>
        access().then(author => capabilities.actions.apply(author, view, action, input, requestId));
      await apply('CreateDraftPrerequisite', { route, id: request.id, requestedAt }, 'z-create-prerequisite');
      await apply('RenameThroughDraftPrerequisite', { route, request, gate, revision: (await live.read(route)).revision }, 'a-rename-via-prerequisite');
      await apply('FinishDraftPrerequisite', { request }, 'm-finish-prerequisite');
      return scene;
    };
    const scene = await propose(request);
    assert.equal(prepared, 1);
    await assert.rejects(live.read(request), /unavailable/);
    const merge = (id: string, revision: number) => access().then(author => capabilities.actions.apply(author, model, 'MergeReviewedRoute',
      { route, scenarioId: id, revision }, 'commit-prefix-' + id));

    const inspection = await f.scenarios.inspect(await access(), model, scene.id);
    const replaceProposalName = (name: string) => f.db.query(
      `UPDATE ${f.db.schema}.scenario_objects SET properties=jsonb_set(properties,'{name}',to_jsonb($3::text))
        WHERE scenario_id=$1 AND type='Route' AND id=$2`, [scene.id, route.id, name]);
    await replaceProposalName('Unjournaled name');
    await assert.rejects(merge(scene.id, inspection.revision), /replay differs/);
    assert.equal((await live.read(route)).properties.name, 'Original name');
    await assert.rejects(live.read(request), /unavailable/);
    await replaceProposalName('Reviewed name');
    const firstStep = (await f.db.query(`SELECT edits FROM ${f.db.schema}.scenario_actions
      WHERE scenario_id=$1 AND request_id='z-create-prerequisite'`, [scene.id])).rows[0]!;
    const replaceStep = (edits: unknown) => f.db.query(`UPDATE ${f.db.schema}.scenario_actions SET edits=$2
      WHERE scenario_id=$1 AND request_id='z-create-prerequisite'`, [scene.id, edits === null ? null : JSON.stringify(edits)]);
    await replaceStep(null);
    await assert.rejects(merge(scene.id, inspection.revision), /complete Action journal/);
    await replaceStep(firstStep.edits);

    await live.edit(route, 1, { name: 'Conflicting live name' });
    assert.equal((await f.scenarios.inspect(await access(), model, scene.id)).conflicts, true);
    await assert.rejects(merge(scene.id, inspection.revision), /review again/);
    await live.edit(route, 2, { name: 'Original name' });

    await f.scenarios.inviteReviewers(await access(), model, scene.id, inspection.revision, ['route-reviewer']);
    const reviewed = await f.scenarios.inspectReview(await reviewer(), model, scene.id);
    await f.scenarios.approveReview(await reviewer(), model, scene.id, reviewed.revision, reviewed.snapshot);
    await live.edit(gate, 1, { status: 'quoted' });
    await assert.rejects(merge(scene.id, reviewed.revision), /submission criteria/);
    assert.equal((await f.scenarios.inspect(await access(), model, scene.id)).revision, reviewed.revision);
    await live.edit(gate, 2, { status: 'requested' });
    await live.edit(route, 3, { memo: 'Unrelated live note' });
    const compatible = await f.scenarios.inspectReview(await reviewer(), model, scene.id);
    assert.equal(compatible.conflicts, false);
    assert.equal(compatible.snapshot, reviewed.snapshot);
    await merge(scene.id, reviewed.revision);
    assert.equal(prepared, 1);
    assert.equal((await live.read(request)).properties.status, 'quoted');
    assert.equal((await live.follow(request, 'route'))[0]?.ref.id, route.id);
    assert.deepEqual((await live.read(route)).properties, { id: route.id, name: 'Reviewed name', memo: 'Unrelated live note' });

    const second = await propose({ type: 'RideRequest', id: 'second-draft-request' });
    const secondInspection = await f.scenarios.inspect(await access(), model, second.id);
    await f.scenarios.inviteReviewers(await access(), model, second.id, secondInspection.revision, ['route-reviewer']);
    const oldReview = await f.scenarios.inspectReview(await reviewer(), model, second.id);
    await f.scenarios.approveReview(await reviewer(), model, second.id, oldReview.revision, oldReview.snapshot);
    await live.edit(route, (await live.read(route)).revision, { memo: 'Rebased note' });
    const rebased = await f.scenarios.rebase(await access(), model, second.id, oldReview.revision);
    await assert.rejects(merge(second.id, oldReview.revision), /changed after review/);
    await assert.rejects(merge(second.id, rebased.revision), /requires approval/);
    const current = await f.scenarios.inspectReview(await reviewer(), model, second.id);
    await f.scenarios.approveReview(await reviewer(), model, second.id, current.revision, current.snapshot);
    await merge(second.id, current.revision);
    assert.equal(prepared, 2);
    assert.equal((await live.read(route)).properties.memo, 'Rebased note');
  } finally { await f.close(); }
});

test('Action compensation restores edits once and rejects newer object revisions',async()=>{
  const f=await lifecycleFixture();try{
    const document=structuredClone(f.model.document);
    document.actionTypes.push({apiName:'RenameRoute',description:'Rename a route',parameters:{type:'object',properties:{route:{type:'object',properties:{type:{type:'string'},id:{type:'string'}},required:['type','id'],additionalProperties:false},revision:{type:'integer'},name:{type:'string'}},required:['route','revision','name'],additionalProperties:false},objectParameters:{route:'Route'},submissionCriteria:[],rules:[{op:'editObject',object:{parameter:'route'},expectedRevision:{parameter:'revision'},properties:{name:{parameter:'name'}}}],result:{type:'Route',id:{parameter:'route',path:['id']}}});
    const model=await f.metadata.publish(document,f.capabilities,f.publisher);
    await setGrants(f.db,principal.owner,businessGrants(model));const access=await Access.load(f.db,principal),graph=new Objects(f.db,model,access),ref={type:'Route',id:'undo'};
    await graph.create(ref,{id:ref.id,name:'Before'});
    await f.capabilities.actions.apply(access,model,'RenameRoute',{route:ref,revision:1,name:'After'},'rename');
    const undone=await f.capabilities.actions.undo(access,model,'rename','undo-rename');
    assert.equal((await graph.read(ref)).properties.name,'Before');assert.equal(undone.externalEffectsReversed,false);
    assert.deepEqual(await f.capabilities.actions.undo(access,model,'rename','undo-rename'),undone);
    await assert.rejects(f.capabilities.actions.undo(access,model,'rename','another-undo'),/already undone/);
    const latest=await graph.read(ref);
    await f.capabilities.actions.apply(access,model,'RenameRoute',{route:ref,revision:latest.revision,name:'Second'},'rename-again');
    await graph.edit(ref,(await graph.read(ref)).revision,{name:'Newer user edit'});
    await assert.rejects(f.capabilities.actions.undo(access,model,'rename-again','late-undo'),/changed after/);
    assert.equal((await graph.read(ref)).properties.name,'Newer user edit');
  }finally{await f.close();}
});

test('undo cancels pending effects atomically and rejects an effect already in flight',async()=>{
  const f=await lifecycleFixture();let finish:()=>void=()=>{};try{
    let entered:()=>void=()=>{},delivered=0;
    const started=new Promise<void>(resolve=>{entered=resolve;}),gate=new Promise<void>(resolve=>{finish=resolve;});
    const handlers=new Map<string,EffectHandler>([['Notice',async()=>{delivered++;entered();await gate;}]]);
    const capabilities=createCapabilities(f.db,f.source,{effects:handlers}),document=structuredClone(f.model.document);
    document.actionTypes.push({apiName:'CreateUndoRoute',description:'Create and notify',parameters:{type:'object',properties:{id:{type:'string'}},required:['id'],additionalProperties:false},objectParameters:{},submissionCriteria:[],rules:[{op:'createObject',object:{type:'Route',id:{parameter:'id'}},properties:{id:{parameter:'id'},name:{literal:'New route'}}}],result:{type:'Route',id:{parameter:'id'}},effects:[{name:'Notice',handler:'Notice',payload:{id:{parameter:'id'}}}]});
    const model=await f.metadata.publish(document,capabilities,f.publisher);
    await setGrants(f.db,principal.owner,businessGrants(model));const access=await Access.load(f.db,principal),effects=new Effects(f.db,handlers),actions=new Actions(f.db,capabilities.functions,effects);
    await actions.apply(access,model,'CreateUndoRoute',{id:'pending'},'pending');
    const result=await actions.undo(access,model,'pending','undo-pending');assert.equal(result.pendingEffectsCanceled,1);
    assert.equal((await effects.status(access,'pending'))[0]!.state,'canceled');assert.equal(await effects.runOne(),false);assert.equal(delivered,0);
    await actions.apply(access,model,'CreateUndoRoute',{id:'working'},'working');
    const running=effects.runOne();await started;
    await assert.rejects(actions.undo(access,model,'working','undo-working'),/in flight/);
    finish();await running;
    const completed=await actions.undo(access,model,'working','undo-working');assert.equal(completed.externalEffectsReversed,false);assert.equal(delivered,1);
  }finally{finish();await f.close();}
});

test('declarative struct edits, scoped scenario merge, unlink and deletion use atomic Action entrypoints',async()=>{
  const f=await lifecycleFixture();try{
    const document=structuredClone(f.model.document);
    document.objectTypes.find(type=>type.apiName==='Route')!.properties.details={description:'Route details',schema:{type:'object',properties:{x:{type:'number'},y:{type:'number'}},required:['x','y'],additionalProperties:false},required:false};
    const object={type:'object',properties:{type:{type:'string'},id:{type:'string'}},required:['type','id'],additionalProperties:false};
    document.actionTypes.push({apiName:'EditDetails',description:'Edit one struct field',parameters:{type:'object',properties:{route:object,revision:{type:'integer'},x:{type:'number'}},required:['route','revision','x'],additionalProperties:false},objectParameters:{route:'Route'},submissionCriteria:[],rules:[{op:'editStruct',object:{parameter:'route'},expectedRevision:{parameter:'revision'},property:'details',fields:{x:{parameter:'x'}}}],result:{type:'Route',id:{parameter:'route',path:['id']}}});
    document.actionTypes.push({apiName:'MergeRoutes',description:'Merge reviewed route changes',parameters:{type:'object',properties:{scenarioId:{type:'string'},revision:{type:'integer'},route:object},required:['scenarioId','revision','route'],additionalProperties:false},objectParameters:{},submissionCriteria:[],rules:[{op:'applyScenario',scenario:{parameter:'scenarioId'},expectedRevision:{parameter:'revision'},objectTypes:['Route'],linkTypes:[]}],result:{type:'Route',id:{parameter:'route',path:['id']}}});
    document.actionTypes.push({apiName:'DeleteRoute',description:'Delete a route',parameters:{type:'object',properties:{route:object,revision:{type:'integer'}},required:['route','revision'],additionalProperties:false},objectParameters:{route:'Route'},submissionCriteria:[],rules:[{op:'deleteObject',object:{parameter:'route'},expectedRevision:{parameter:'revision'}}],result:{type:'Route',id:{parameter:'route',path:['id']}}});
    document.actionTypes.push({apiName:'UnlinkRequest',description:'Remove the request route relation',parameters:{type:'object',properties:{route:object,request:object},required:['route','request'],additionalProperties:false},objectParameters:{route:'Route',request:'RideRequest'},submissionCriteria:[],rules:[{op:'removeLink',link:'RequestRoute',from:{type:'RideRequest',id:{parameter:'request',path:['id']}},to:{type:'Route',id:{parameter:'route',path:['id']}}}],result:{type:'Route',id:{parameter:'route',path:['id']}}});
    const model=await f.metadata.publish(document,f.capabilities,f.publisher);
    await setGrants(f.db,principal.owner,businessGrants(model));const access=await Access.load(f.db,principal),graph=new Objects(f.db,model,access),route={type:'Route',id:'rules'};
    await graph.create(route,{id:route.id,name:'Rules',details:{x:1,y:2}});
    const scenario=await f.scenarios.create(access,model,{requestId:'rules',name:'Rules'}),view=await f.scenarios.view(access,model,scenario.id);
    await f.capabilities.actions.apply(access,view,'EditDetails',{route,revision:1,x:3},'edit-details');
    assert.deepEqual((await graph.read(route)).properties.details,{x:1,y:2});
    const inspected=await f.scenarios.inspect(access,model,scenario.id);
    await f.capabilities.actions.apply(access,model,'MergeRoutes',{route,scenarioId:scenario.id,revision:inspected.revision},'merge-rules');
    assert.deepEqual((await graph.read(route)).properties.details,{x:3,y:2});
    const request={type:'RideRequest',id:'unlink-request'};
    await graph.create(request,{id:request.id,name:'Unlink',status:'requested',requestedAt:new Date().toISOString()});
    await graph.link({type:'RequestRoute',from:request,to:route});
    await f.capabilities.actions.apply(access,model,'UnlinkRequest',{route,request},'unlink-request');
    assert.equal((await graph.follow(request,'route')).length,0);
    await f.capabilities.actions.undo(access,model,'unlink-request','restore-link');
    assert.equal((await graph.follow(request,'route')).length,1);
    await f.capabilities.actions.apply(access,model,'DeleteRoute',{route,revision:2},'delete-rules');
    await assert.rejects(graph.read(route),/unavailable/);
    await f.capabilities.actions.undo(access,model,'delete-rules','restore-rules');
    assert.deepEqual((await graph.read(route)).properties.details,{x:3,y:2});
    assert.equal((await graph.follow(request,'route')).length,1);
  }finally{await f.close();}
});

class ReplanningDriver extends PlanningFixtureAgent {
  override async run(prompt:string,tools:Parameters<PlanningFixtureAgent['run']>[1]){
    const task=JSON.parse(prompt.split('\n').at(-1)!),input=JSON.parse(task.userRequest.message).planning;
    if(!input.plan)return super.run(prompt,tools);
    const scene=await tools.get('create_scenario')!.invoke({requestId:'replan',name:'Replanned alternative'}) as {id:string};
    const plan=await tools.get('apply_action')!.invoke({action:'PrepareSchedulePlan',input:{...input,scenarioId:scene.id}}) as ObjectRef;
    if(!plan.id)return;
    const query=await tools.get('query_ontology')!.invoke({scenarioId:scene.id,queries:[{type:'ScheduledActivity',from:{object:plan,link:'activities'}}]}) as {items:{ref:ObjectRef;revision:number}[]}[];
    const activity=query[0]!.items[0]!;
    const slots=await tools.get('evaluate_function')!.invoke({scenarioId:scene.id,function:'findScheduleSlots',input:{plan,ignoreActivity:activity.ref}}) as {slots:{start:string;end:string}[]};
    await tools.get('apply_action')!.invoke({scenarioId:scene.id,action:'SaveScheduleActivity',input:{plan,id:'meeting',revision:activity.revision,name:'Moved meeting',...slots.slots[0]}});
    await tools.get('complete_with_function')!.invoke({scenarioId:scene.id,function:'readSchedulePlan',input:{plan}});
  }
}
async function planTask(f:Awaited<ReturnType<typeof lifecycleFixture>>,input:ReturnType<typeof planningInput>&{plan?:ObjectRef},requestId:string){
  const task=await f.tasks.submit(principal,{requestId,message:JSON.stringify({planning:input})});await f.worker.runOne();
  const pending=await f.tasks.get(principal,task.id);assert.equal(pending.state,'input-required',JSON.stringify(pending));
  const request=pending.result as {requestId:string};
  await new PARequests(f.tasks).respond(principal,task.id,{requestId:request.requestId,response:calendarAnswer(input)});await f.worker.runOne();
  const done=await f.tasks.get(principal,task.id);assert.equal(done.state,'completed',JSON.stringify(done));
  return done.result as {plan:{ref:ObjectRef;properties:Record<string,unknown>};scenarioId:string;validation:{valid:boolean}};
}
test('replanning and discarding preserve the live plan and reviewed merge changes its coverage atomically',async()=>{
  const f=await lifecycleFixture(new ReplanningDriver());try{
    const first=await planTask(f,planningInput(),'initial');
    const initial=await f.scenarios.inspect(f.access,f.model,first.scenarioId);
    await f.capabilities.actions.apply(f.access,f.model,'CommitSchedulePlan',{plan:first.plan.ref,scenarioId:initial.id,revision:initial.revision},'initial-merge');
    const graph=new Objects(f.db,f.model,f.access),before=await graph.read(first.plan.ref),snapshot=(await graph.follow(first.plan.ref,'availability'))[0]!;
    const start=Date.parse(String(before.properties.end))+3600000;
    const input={...planningInput(),title:'Candidate plan',start:new Date(start).toISOString(),end:new Date(start+14400000).toISOString(),plan:first.plan.ref};
    const draft=await planTask(f,input,'replan-discard');
    assert.equal(draft.validation.valid,true);assert.deepEqual(await graph.read(first.plan.ref),before);
    assert.deepEqual((await graph.follow(first.plan.ref,'availability'))[0],snapshot);
    const inspected=await f.scenarios.inspect(f.access,f.model,draft.scenarioId);await f.scenarios.discard(f.access,f.model,inspected.id,inspected.revision);
    assert.deepEqual(await graph.read(first.plan.ref),before);
    const selected=await planTask(f,input,'replan-merge'),reviewed=await f.scenarios.inspect(f.access,f.model,selected.scenarioId);
    await f.capabilities.actions.apply(f.access,f.model,'CommitSchedulePlan',{plan:first.plan.ref,scenarioId:reviewed.id,revision:reviewed.revision},'reviewed-replan');
    assert.equal((await graph.read(first.plan.ref)).properties.name,'Candidate plan');
    assert.equal((await graph.follow(first.plan.ref,'availability'))[0]!.properties.start,input.start);
  }finally{await f.close();}
});

test('past proposed slots are reported and rejected by final merge',async()=>{
  const f=await lifecycleFixture();try{
    const now=Date.now(),input={...planningInput(),start:new Date(now-2*3600000).toISOString(),end:new Date(now+2*3600000).toISOString()};
    const first=await planTask(f,input,'past-window'),scenario=await f.scenarios.create(f.access,f.model,{requestId:'past-slot',name:'Past slot'});
    const view=await f.scenarios.view(f.access,f.model,scenario.id);
    await f.capabilities.actions.apply(f.access,view,'SaveScheduleActivity',{plan:first.plan.ref,id:'past',name:'Past',start:new Date(now-50*60000).toISOString(),end:new Date(now-20*60000).toISOString()},'save-past');
    const validation=await f.capabilities.functions.invoke(view,'validateSchedule',{plan:first.plan.ref},{principal,objects:new Objects(f.db,view,f.access),signal:AbortSignal.timeout(5000)}) as {valid:boolean;violations:{code:string}[]};
    assert.equal(validation.valid,false);assert(validation.violations.some(item=>item.code==='activity_in_past'));
    const inspected=await f.scenarios.inspect(f.access,f.model,scenario.id);
    await assert.rejects(f.capabilities.actions.apply(f.access,f.model,'CommitSchedulePlan',{plan:first.plan.ref,scenarioId:scenario.id,revision:inspected.revision},'merge-past'),/constraints/);
    assert.equal((await new Objects(f.db,f.model,f.access).query({type:'ScheduledActivity'})).items.length,0);
  }finally{await f.close();}
});

test('returned activity references support rescheduling without the original creation identifier',async()=>{
  const f=await lifecycleFixture();try{
    const first=await planTask(f,planningInput(),'reference-edit');
    const view=await f.scenarios.view(f.access,f.model,first.scenarioId),graph=new Objects(f.db,view,f.access);
    const activity=(await graph.follow(first.plan.ref,'activities'))[0]!;
    const start=new Date(Date.parse(String(activity.properties.start))+3600000).toISOString(),end=new Date(Date.parse(String(activity.properties.end))+3600000).toISOString();
    const input={plan:first.plan.ref,id:activity.ref.id,activity:activity.ref,revision:activity.revision,name:'Moved by reference',start,end};
    const updated=await f.capabilities.actions.apply(f.access,view,'SaveScheduleActivity',input,'move-reference');
    assert.deepEqual(updated,activity.ref);
    assert.equal((await graph.read(activity.ref)).properties.start,start);
    assert.equal((await graph.follow(first.plan.ref,'activities')).length,1);
    await assert.rejects(f.capabilities.actions.apply(f.access,view,'SaveScheduleActivity',{...input,revision:undefined},'missing-revision'),/requires its current revision/);
    await assert.rejects(f.capabilities.actions.apply(f.access,view,'SaveScheduleActivity',{...input,activity:{type:'Route',id:activity.ref.id}},'wrong-type'),/ScheduledActivity/);
    const other=await planTask(f,planningInput(),'different-plan');
    await assert.rejects(f.capabilities.actions.apply(f.access,view,'SaveScheduleActivity',{...input,plan:other.plan.ref,revision:activity.revision+1},'wrong-plan'),/does not belong/);
  }finally{await f.close();}
});

test('typed scenario SDK scopes HTTP calls and propagates service errors',async()=>{
  const calls:{url:string;body:any;token:string|null}[]=[];
  const fetcher:typeof fetch=async(url,init)=>{
    calls.push({url:String(url),body:init?.body?JSON.parse(String(init.body)):null,token:new Headers(init?.headers).get('Authorization')});
    if(String(url).endsWith('/discard'))return new Response(JSON.stringify({error:'Scenario revision changed'}),{status:409});
    return new Response(JSON.stringify({items:[],id:'scenario'}),{status:200});
  };
  const client=new OntologyClient({baseUrl:'https://example.test/',token:async()=>'host-token',fetch:fetcher}),scenario=client.scenario('scenario','session');
  await scenario.query({type:'Route'});await scenario.evaluate('readSchedulePlan',{plan:{type:'SchedulePlan',id:'plan'}});
  await scenario.merge('CommitSchedulePlan','merge',3,{plan:{type:'SchedulePlan',id:'plan'}});
  await scenario.closeSession();
  assert(calls.every(call=>call.token==='Bearer host-token'));
  assert.equal(calls[0]!.body.scenarioId,'scenario');assert.equal(calls[2]!.body.scenarioId,undefined);
  assert.equal(calls[2]!.body.input.revision,3);assert.equal(calls[3]!.body.sessionId,'session');
  await assert.rejects(scenario.discard(2),error=>error instanceof OntologyHttpError&&error.status===409);
});
