import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fixture,principal} from './fixture.js';
import {createApp} from '../apps/gateway/app.js';
import {readConfig} from '../packages/core/config.js';
import {Applications} from '../packages/runtime/applications.js';
import {Objects} from '../packages/runtime/objects.js';
import {Scenarios} from '../packages/runtime/scenarios.js';
import {setGrants,businessGrants,Access} from '../packages/runtime/access.js';
import {OntologyClient} from '../packages/sdk/client.js';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { constants as vmConstants, runInNewContext } from 'node:vm';
import express from 'express';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { jwtVerifier } from '../apps/gateway/auth.js';

const modelFile=Buffer.from('solid test\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid test\n');

async function workbenchScripts() {
  const assets = ['../apps/ontology-workbench/core.js', '../apps/workbench/app.js'];
  return (await Promise.all(assets.map(path => readFile(new URL(path, import.meta.url), 'utf8')))).join('\n');
}

const workbenchVmOptions = {
  filename: fileURLToPath(new URL('../apps/ontology-workbench/core.js', import.meta.url)),
  importModuleDynamically: vmConstants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
};

function createDomNode() {
  const classes = new Set<string>();
  const attributes = new Map<string, string>();
  return {
    isConnected: true,
    hidden: false,
    title: '',
    textContent: '',
    dataset: {} as Record<string, string>,
    style: {} as Record<string, string>,
    classList: {
      add: (...names: string[]) => { for (const name of names) classes.add(name); },
      remove: (...names: string[]) => { for (const name of names) classes.delete(name); },
      toggle: (name: string, force?: boolean) => {
        const next = force ?? !classes.has(name);
        if (next) classes.add(name); else classes.delete(name);
        return next;
      },
      contains: (name: string) => classes.has(name),
    },
    setAttribute: (name: string, value: string) => { attributes.set(name, String(value)); },
    getAttribute: (name: string) => attributes.get(name) ?? null,
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    append() {},
    replaceChildren() {},
    close() {},
    addEventListener() {},
  };
}

function collectText(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(collectText).join('');
  if (value && typeof value === 'object' && 'textContent' in value) return String((value as { textContent?: unknown }).textContent ?? '');
  return '';
}

test('workbench renders relationship conflicts, manages Scenario reviews and scopes queries', async () => {
  const buttons = new Map<string, () => Promise<void>>();
  const controls: { value: string; placeholder?: string }[] = [];
  const tables: { headers: string[]; rows: unknown[][]; click?: (index: number) => Promise<void> }[] = [];
  const requests: { path: string; input: Record<string, unknown> }[] = [];
  const rendered: string[] = [];
  const node = () => createDomNode();
  const scenarioId = 'scenario-ui-fixture';
  let decisionMemory: unknown;
  let scenarioRevision = 2;
  let reviewers: string[] = [];
  const processRule = { id: 'process-rule-fixture', revision: 2, name: 'Late trip', enabled: true,
    process: { type: 'EventTripStateLog', to: 'authorized', dwellSeconds: 7200 }, workflow: 'workflow-fixture' };
  const context = {
    AbortController,
    performance,
    setTimeout,
    clearTimeout,
    document: { querySelector: (selector: string) => selector === '#ontology-name' ? { ...node(), value: 'Eigos' } : node(), querySelectorAll: () => [] },
    sessionStorage: { getItem: () => null },
    window: { addEventListener() {} },
    uiElement: (_tag: string, attributes: Record<string, unknown> = {}, ...children: unknown[]) => {
      for (const child of children) if (typeof child === 'string') rendered.push(child);
      const control = { ...node(), value: '', textContent: collectText(children), ...attributes };
      controls.push(control);
      return control;
    },
    uiSelect: (_options: unknown, value: string) => {
      const control = { ...node(), value };
      controls.push(control);
      return control;
    },
    uiButton: (label: string, action: () => Promise<void>) => { buttons.set(label, action); return node(); },
    uiTable: (headers: string[], rows: unknown[][], click?: (index: number) => Promise<void>) => {
      tables.push({ headers, rows, click });
      return node();
    },
    uiNode: node,
    uiRequest: async (path: string, input: Record<string, unknown>) => {
      requests.push({ path, input: JSON.parse(JSON.stringify(input ?? {})) });
      if (path.startsWith('/ontology/scenarios?')) return { items: [{ id: scenarioId, name: 'Proposal' }] };
      if (path.startsWith('/ontology/scenarios/')) return {
        name: 'Proposal', revision: scenarioRevision, objects: [], review: { canInvite: true, reviewers },
        links: [
          { type: 'RequestRoute', from: { id: 'request' }, to: { id: 'route' }, removed: false, conflict: true },
          { type: 'RequestRoute', from: { id: 'resolved' }, to: { id: 'route' }, removed: true, conflict: false },
        ],
      };
      if (path === '/ontology/services/invite_scenario_reviewers') {
        reviewers = input.reviewers as string[];
        return { revision: ++scenarioRevision };
      }
      if (path === '/ontology/services/rebase_scenario') return { revision: ++scenarioRevision };
      if (path === '/ontology/services/pending_scenario_reviews') return {
        items: [{ id: scenarioId, name: 'Hotel replan', revision: 3, approved: false, conflicts: false }],
      };
      if (path === '/ontology/services/inspect_scenario_review') return {
        id: scenarioId, name: 'Hotel replan', revision: 3, snapshot: 'review-snapshot', objects: [{
          ref: { type: 'SchedulePlan', id: 'plan' }, editedFields: ['state'],
          before: { state: 'prepared' }, after: { state: 'confirmed' },
        }], links: [], evidence: [], decisionMemory,
      };
      if (path === '/ontology/services/rules') return {
        items: [{id:'object-rule-fixture', name:'Open trip', query:{type:'EventTrip'}, enabled:false}, processRule],
      };
      return { items: [] };
    },
  };
  const source = await workbenchScripts();
  const workbench = runInNewContext(source + `
    element = uiElement;
    select = uiSelect;
    button = uiButton;
    table = uiTable;
    surface = heading = field = empty = modal = uiNode;
    notice = () => {};
    rawFetchJson = uiRequest;
    request = uiRequest;
    ({ state, renderScenarios, renderObjects, semanticDialog, renderRules, renderProcesses });
  `, context, workbenchVmOptions);
  workbench.state.model = {
    objectTypes: [{ apiName: 'Route', displayName: 'Route', primaryKey: 'id', titleProperty: 'name',
      properties: { id: { schema: { type: 'string' } }, name: { schema: { type: 'string' } } } }],
    functionTypes: [{ apiName: 'Embed', version: '1', returns: { type: 'array', items: { type: 'number' } } }],
  };
  workbench.state.scenario = scenarioId;
  await workbench.renderScenarios();
  await tables[0]!.click!(0);
  const links = tables.find(table => table.headers[0] === '关系')!;
  assert.equal(links.headers[4], '冲突');
  assert.equal(links.rows[0]![4], '需要处理');
  assert.equal(links.rows[1]![4], '无');
  await buttons.get('邀请审阅')!();
  controls.find(control => control.placeholder === '每行一个审阅身份')!.value = 'reviewer-1\nreviewer-2\nreviewer-1';
  await buttons.get('保存审阅人')!();
  assert.deepEqual(requests.find(item => item.path === '/ontology/services/invite_scenario_reviewers')?.input,
    { id: scenarioId, revision: 2, reviewers: ['reviewer-1', 'reviewer-2'], _ontology: 'Eigos' });
  await buttons.get('同步正式数据')!();
  assert.deepEqual(requests.find(item => item.path === '/ontology/services/rebase_scenario')?.input,
    { id: scenarioId, revision: 3, _ontology: 'Eigos' });

  await workbench.renderObjects();
  controls.find(control => control.value === 'text')!.value = 'semantic';
  controls.find(control => control.placeholder === '语义索引名称')!.value = 'RouteMeaning';
  controls.find(control => control.placeholder === '搜索对象名称或属性值')!.value = 'rail';
  await buttons.get('查询')!();
  assert.deepEqual(requests.at(-1), {
    path: '/ontology/services/semantic_search',
    input: { name: 'RouteMeaning', text: 'rail', scenarioId, _ontology: 'Eigos' },
  });
  workbench.semanticDialog('Route');
  await buttons.get('检查索引')!();
  assert.equal(requests.at(-1)!.input.scenarioId, scenarioId);
  workbench.state.scenario = null;
  await buttons.get('查询')!();
  assert.equal(Object.hasOwn(requests.at(-1)!.input, 'scenarioId'), false);

  await workbench.renderRules();
  const rules = tables.find(table => table.headers[0] === '规则')!;
  assert.equal(collectText(rules.rows[0]![1]), 'EventTrip');
  assert.equal(collectText(rules.rows[1]![1]), 'EventTripStateLog · 任意 → authorized · 7200 秒');
  await buttons.get('停用')!();
  assert.deepEqual(requests.find(item => item.path === '/ontology/services/save_rule')?.input,
    { ...processRule, enabled:false, _ontology:'Eigos' });

  await workbench.renderProcesses();
  await tables.find(table => table.headers[0] === '方案')!.click!(0);
  assert.equal(tables.find(table => table.headers[1] === '字段')?.rows[0]?.[3], 'confirmed');
  await buttons.get('批准此版本')!();
  assert.deepEqual(requests.find(item => item.path === '/ontology/services/approve_scenario_review')?.input,
    { id: scenarioId, revision: 3, snapshot: 'review-snapshot', _ontology: 'Eigos' });

  const judgment = { reason: 'Take the later transfer', alternative: 'Leave earlier',
    rejectedBecause: 'Extra waiting', assumption: 'A 25 minute journey', expectedTravelMinutes: 25 };
  decisionMemory = { departure: '2027-03-02T06:00:00Z', arriveBy: '2027-03-02T06:40:00Z', prior: [{
    date: '2027-03-01', judgment, expectedBufferMinutes: 15, actualBufferMinutes: 5, actualTravelMinutes: 35,
    assessment: 'refuted', lesson: 'Allow more travel time', appliesWhen: 'The same departure hour',
  }] };
  const approvalCount = requests.filter(item => item.path.endsWith('/approve_scenario_review')).length;
  const controlStart = controls.length;
  await tables.find(table => table.headers[0] === '方案')!.click!(0);
  assert.ok(rendered.includes('当时的理由 Take the later transfer'));
  assert.ok(rendered.includes('预计提前 15 分钟，实测提前 5 分钟（车程 35 分钟）'));
  assert.ok(rendered.includes('教训 Allow more travel time'));
  assert.equal(requests.filter(item => item.path.endsWith('/approve_scenario_review')).length, approvalCount);
  const newJudgment = { ...judgment, reason: 'Use the observed time', expectedTravelMinutes: 35 };
  Object.values(newJudgment).forEach((value, index) => { controls[controlStart + index]!.value = String(value); });
  await buttons.get('批准此版本')!();
  assert.deepEqual(requests.filter(item => item.path.endsWith('/approve_scenario_review')).at(-1)?.input.decision, newJudgment);
});

test('workbench serves guarded assets and normal HTTP model, media and SDK scenario operations',async()=>{
  const f=await fixture(),token='workbench-test-token-'.repeat(3);
  const config=readConfig({DATABASE_URL:process.env.EIGOS_TEST_DATABASE_URL,EIGOS_AUTH_MODE:'development',EIGOS_DEV_TOKEN:token});
  const server=createApp(config,f.db,f.source).app.listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  const address=server.address();assert(address&&typeof address!=='string');const base=`http://127.0.0.1:${address.port}`;
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
  try{
    const html=await fetch(base+'/workbench/');assert.equal(html.status,200);assert((await html.text()).includes('Ontology 工作台'));assert(html.headers.get('content-security-policy')?.includes("object-src 'none'"));
    const shell = await (await fetch(base+'/workbench/')).text();
    assert.match(shell, /value="Eigos"/);
    assert.match(shell, /data-page="schedule"/);
    assert.match(shell, /data-page="map"/);
    assert.match(await (await fetch(base+'/workbench/app.js')).text(), /runHotelWorkflow/);
    const core = await (await fetch(base+'/workbench/core.js')).text();
    assert.match(core, /function renderModel/);
    assert.doesNotMatch(core, /runHotelWorkflow|CommitSchedulePlan/);
    assert.equal(html.headers.get('permissions-policy'),'geolocation=(self)');
    assert.equal((await fetch(base+'/workbench/task-location.js')).status,200);
    assert.equal((await fetch(base+'/ontology/media',{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:modelFile})).status,401);
    const uploaded=await fetch(base+'/ontology/media',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/octet-stream','X-Asset-Name':'Triangle','X-Asset-Format':'stl'},body:modelFile});
    assert.equal(uploaded.status,200);const ref=await uploaded.json() as {type:string;id:string};
    const file=await fetch(base+'/ontology/media/'+ref.id,{headers});assert.equal(file.status,200);assert.deepEqual(Buffer.from(await file.arrayBuffer()),modelFile);
    const annotation=await fetch(base+'/ontology/actions',{method:'POST',headers,body:JSON.stringify({requestId:'measure',action:'AnnotateGeometry',input:{id:'measure',asset:ref,name:'Distance',note:'Test measurement',kind:'measurement',points:[[0,0,0],[3,4,0]]}})});
    assert.equal(annotation.status,200);
    assert.equal((await new Objects(f.db,f.model,f.access).read({type:'GeometryAnnotation',id:'measure'})).properties.distance,5);
    const client=new OntologyClient({baseUrl:base,token});
    assert((await client.describe()).objectTypes.some(type=>type.apiName==='OntologyScenario'));
    const session=await client.openSession(300),scenario=await client.createScenario({requestId:'sdk-temporary',name:'SDK temporary',kind:'temporary',sessionId:session.id});
    assert.equal((await scenario.inspect()).name,'SDK temporary');await client.service('close_scenario_session',{sessionId:session.id});await assert.rejects(scenario.inspect());
    assert.equal((await fetch(base + '/workbench/scenario-evaluation.js')).status, 200);
    assert.equal((await fetch(base + '/workbench/scenario-trial-form.js')).status, 200);
    const options = await client.service<{actions:string[]; functions:string[]}>('scenario_trial_options', {});
    assert(options.actions.includes('SaveScheduleActivity'));
    assert(options.functions.includes('validateSchedule'));
    assert(!options.actions.includes('CommitSchedulePlan'));
    assert(!options.functions.includes('SaveScheduleActivity'));
    const a = await client.createScenario({ requestId: 'sdk-compare-a', name: 'First' });
    const b = await client.createScenario({ requestId: 'sdk-compare-b', name: 'Second' });
    const comparison = await client.compareScenarios({ scenarios: [{ id: a.id, revision: 1 }, { id: b.id, revision: 1 }] });
    assert.deepEqual(comparison.scenarios.map(row => row.name), ['First', 'Second']);
    const list=await client.service<{items:unknown[]}>('published_workflows',{});assert.deepEqual(list.items,[]);
    await assert.rejects(client.service('workflows',{}),/edit_definition/);
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));await f.close();}
});

test('media registration rejects invalid formats and incomplete measurements',async()=>{
  const f=await fixture();try{
    const app=new Applications(f.db);
    await assert.rejects(app.upload(f.access,f.model,f.capabilities.actions,Buffer.from('not a model'),{name:'bad',format:'glb'}),/GLB/);
    const ref=await app.upload(f.access,f.model,f.capabilities.actions,modelFile,{name:'triangle',format:'stl',units:'m'});
    await assert.rejects(f.capabilities.actions.apply(f.access,f.model,'AnnotateGeometry',{id:'bad',asset:ref,name:'Bad',note:'',kind:'measurement',points:[[0,0,0]]},'bad-measure'),/two positions/);
    await setGrants(f.db,'another',businessGrants(f.model));
    await assert.rejects(app.download(await Access.load(f.db,{owner:'another',scopes:principal.scopes}),f.model,ref.id),/unavailable/);
  }finally{await f.close();}
});

test('bundled domains exercise reusable metadata, nested coordinate search and derived counts',async()=>{
  const f=await fixture();try{
    assert(f.model.document.sharedProperties?.length);assert(f.model.document.valueTypes?.length);assert(f.model.document.structTypes?.length);
    const graph=new Objects(f.db,f.model,f.access),request={type:'RideRequest',id:'counted'};
    await graph.create(request,{id:request.id,name:'Counted',status:'requested',requestedAt:new Date().toISOString()});
    assert.equal((await graph.read(request)).properties.estimateCount,0);
    const result=await graph.query({type:'RideRequest',filter:{op:'eq',property:'estimateCount',value:0}});assert.equal(result.items.length,1);
    const views=new Applications(f.db);await views.saveView(f.access,f.model,{type:'RideRequest',title:'Inquiry',properties:['name','estimateCount'],links:['estimates'],actions:['EstimateRide'],revision:0});
    assert.deepEqual((await views.view(f.access,f.model,'RideRequest')).properties,['name','estimateCount']);
  }finally{await f.close();}
});

test('media bytes and registration are isolated by Ontology after source access is revoked',async()=>{
  const f=await fixture();try{
    const app=new Applications(f.db),asset=await app.upload(f.access,f.model,f.capabilities.actions,modelFile,{name:'Classified',format:'stl',units:'m'});
    await setGrants(f.db,'deployment',[{resource:'Eigos',permission:'manage_definition'},{resource:'Other',permission:'manage_definition'}]);
    const body=structuredClone(f.model.document);body.id='Other';
    const other=await f.metadata.publish(body,f.capabilities,await Access.load(f.db,{owner:'deployment',scopes:[]}));
    await setGrants(f.db,principal.owner,[...businessGrants(f.model),...businessGrants(other)]);
    await f.db.query(`INSERT INTO ${f.db.schema}.object_policies VALUES('Eigos','GeometryAsset',$1)`,[{read:{all:[{op:'equals',property:'name',value:'Allowed'}],any:[]},properties:{}}]);
    const access=await Access.load(f.db,principal);
    await assert.rejects(app.download(access,f.model,asset.id),/policy/);
    const input={id:asset.id,name:'Visible copy',format:'stl',contentHash:asset.id,byteLength:modelFile.length,units:'m'};
    await assert.rejects(f.capabilities.actions.apply(await Access.load(f.db,principal),other,'RegisterGeometry',input,'cross-ontology-hash'),/Uploaded model/);
    const uploaded=await app.upload(await Access.load(f.db,principal),other,f.capabilities.actions,modelFile,{name:'Visible copy',format:'stl',units:'m'});
    assert.equal(uploaded.id,asset.id);
    assert.deepEqual((await app.download(await Access.load(f.db,principal),other,asset.id)).bytes,modelFile);
  }finally{await f.close();}
});

test('content-addressed registrations survive publication and can be recreated after compensation',async()=>{
  const f=await fixture();try{
    const app=new Applications(f.db),metadata={name:'Reusable triangle',format:'stl',units:'m'};
    const ref=await app.upload(f.access,f.model,f.capabilities.actions,modelFile,metadata);
    const original=(await f.db.query(`SELECT request_id FROM ${f.db.schema}.actions WHERE owner=$1 AND action='RegisterGeometry' AND result->>'id'=$2`,[principal.owner,ref.id])).rows[0]!.request_id as string;
    await f.capabilities.actions.undo(f.access,f.model,original,'undo-upload');
    await assert.rejects(app.download(f.access,f.model,ref.id),/unavailable/);

    const action = f.model.action('RegisterGeometry');
    assert.equal(action.rules?.[0]?.op, 'createObject');
    assert.equal(action.submissionCriteria[0]?.function, 'verifyGeometryUpload');
    const scenarios = new Scenarios(f.db);
    const scene = await scenarios.create(f.access, f.model, { requestId: 'model-scene', name: 'Review geometry' });
    const view = await scenarios.view(f.access, f.model, scene.id);
    const params = { id: ref.id, contentHash: ref.id, byteLength: modelFile.length, ...metadata };
    await assert.rejects(f.capabilities.actions.apply(f.access, view, 'RegisterGeometry',
      { ...params, byteLength: 1 }, 'wrong-geometry-size'), /Uploaded model/);
    assert.deepEqual(await f.capabilities.actions.apply(f.access, view, 'RegisterGeometry', params, 'review-geometry'), ref);
    assert.equal((await new Objects(f.db, view, f.access).read(ref)).properties.contentHash, ref.id);
    await assert.rejects(app.download(f.access, f.model, ref.id), /unavailable/);

    assert.deepEqual(await app.upload(await Access.load(f.db,principal),f.model,f.capabilities.actions,modelFile,metadata),ref);
    assert.deepEqual((await app.download(await Access.load(f.db,principal),f.model,ref.id)).bytes,modelFile);
    assert.deepEqual(await app.upload(await Access.load(f.db,principal),f.model,f.capabilities.actions,modelFile,metadata),ref);
    assert.equal((await new Objects(f.db,f.model,await Access.load(f.db,principal)).query({type:'GeometryAsset'})).items.length,1);
    const body=structuredClone(f.model.document);body.version='next-upload-publication';
    const model=await f.metadata.publish(body,f.capabilities,f.publisher);
    assert.notEqual(model.release,f.model.release);
    assert.deepEqual(await app.upload(await Access.load(f.db,principal),model,f.capabilities.actions,modelFile,metadata),ref);
    assert.deepEqual((await app.download(await Access.load(f.db,principal),model,ref.id)).bytes,modelFile);
  }finally{await f.close();}
});

test('workbench account login preserves separate modeler and reviewer permissions', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const keys = await generateKeyPair('ES256');
  const jwks = createLocalJWKSet({ keys: [{ ...await exportJWK(keys.publicKey), kid: 'workbench' }] });
  const audience = 'eigos-workbench-test', clientId = 'workbench-public-client';
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  let selected = '';
  const challenges = new Map<string, { subject: string; polled: boolean }>();
  const provider = express();
  provider.use(express.urlencoded({ extended: false }));
  const issuerServer = provider.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>(resolve => issuerServer.close(() => resolve())));
  await new Promise<void>(resolve => issuerServer.once('listening', resolve));
  const addr = issuerServer.address();
  assert(addr && typeof addr !== 'string');
  const issuer = 'http://127.0.0.1:' + addr.port + '/';
  const verify = jwtVerifier(issuer, audience, jwks);
  const sign = (subject: string) =>
    new SignJWT({ tenant_id: 'workbench-fixture', scope: 'ontology:read ontology:write',
      azp: subject === 'other-client' ? 'unrelated-client' : clientId })
      .setProtectedHeader({ alg: 'ES256', kid: 'workbench' }).setIssuer(issuer).setAudience(audience)
      .setSubject(subject).setIssuedAt().setExpirationTime('1h').sign(keys.privateKey);
  provider.post('/oauth/device/code', (req, res) => {
    assert.equal(req.body.client_id, clientId);
    assert.equal(req.body.audience, audience);
    assert(req.body.scope.split(' ').includes('ontology:read'));
    const deviceCode = 'device-' + challenges.size;
    challenges.set(deviceCode, { subject: selected, polled: false });
    res.json({ device_code: deviceCode, user_code: 'ABCD-WXYZ', verification_uri_complete: issuer + 'activate',
      expires_in: 180, interval: 5 });
  });
  provider.post('/oauth/token', async (req, res) => {
    const challenge = challenges.get(req.body.device_code);
    assert(challenge);
    assert.equal(req.body.client_id, clientId);
    assert.equal(req.body.grant_type, 'urn:ietf:params:oauth:grant-type:device_code');
    if (!challenge.polled) {
      challenge.polled = true;
      res.status(400).json({ error: 'slow_down' });
      return;
    }
    res.json({ access_token: await sign(challenge.subject), expires_in: 3600 });
  });
  const config = readConfig({
    DATABASE_URL: process.env.EIGOS_TEST_DATABASE_URL, EIGOS_AUTH_MODE: 'jwt',
    OAUTH_ISSUER: issuer, OAUTH_AUDIENCE: audience, OAUTH_JWKS_URL: issuer + 'jwks', OAUTH_WORKBENCH_CLIENT_ID: clientId,
  });
  const server = createApp(config, f.db, f.source, verify).app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  assert.equal((await (await fetch(base + '/workbench/config')).json()).deviceLogin, true);
  const post = (path: string, body: unknown, headers = {}) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  async function login(subject: string) {
    selected = subject;
    const start = await post('/workbench/login/start', {});
    assert.equal(start.status, 200);
    assert.equal(start.headers.get('cache-control'), 'no-store');
    const cookie = start.headers.get('set-cookie')!;
    assert.match(cookie, /HttpOnly; SameSite=Strict/);
    const session = await start.json();
    assert.equal(session.expiresIn, 180);
    assert.equal(session.url, issuer + 'activate');
    const poll = () => post('/workbench/login/poll', { id: session.id }, { Cookie: cookie.split(';')[0]! });
    assert.equal((await post('/workbench/login/poll', { id: session.id })).status, 403);
    assert.equal((await poll()).status, 202);
    clock += 5001;
    const pending = await poll();
    assert.equal(pending.status, 202);
    assert.deepEqual(await pending.json(), { pending: true, interval: 10 });
    clock += 5001;
    assert.equal((await poll()).status, 202);
    clock += 5001;
    const finished = await poll();
    if (subject === 'other-client') {
      assert.equal(finished.status, 403);
      assert.equal((await finished.json()).accessToken, undefined);
      return '';
    }
    assert.equal(finished.status, 200);
    assert.equal(finished.headers.get('cache-control'), 'no-store');
    assert.equal((await poll()).status, 403);
    return (await finished.json()).accessToken as string;
  }
  const builderToken = await login('builder'), reviewerToken = await login('reviewer');
  await login('other-client');
  const who = async (token: string) => {
    const response = await fetch(base + '/identity', { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(response.status, 200);
    return (await response.json()).owner as string;
  };
  const builder = await who(builderToken), reviewer = await who(reviewerToken);
  assert.notEqual(builder, reviewer);
  const common = businessGrants(f.model);
  await setGrants(f.db, builder, [...common, { resource: 'Eigos', permission: 'edit_definition' }]);
  await setGrants(f.db, reviewer, [...common, { resource: 'Eigos', permission: 'manage_definition' }]);
  const builderClient = new OntologyClient({ baseUrl: base, token: builderToken });
  const reviewerClient = new OntologyClient({ baseUrl: base, token: reviewerToken });
  const draft = structuredClone(f.model.document);
  draft.objectTypes.find(type => type.apiName === 'Route')!.description = 'Reviewed in the workbench test';
  const branch = await builderClient.service<{id:string; revision:number}>('create_branch', {
    name: 'Workbench model proposal', ontology: 'Eigos', body: draft,
  });
  const prepared = await builderClient.service<{id:string; revision:number; release:string}>('prepare_branch', {
    id: branch.id, revision: branch.revision,
  });
  assert.equal((await f.metadata.active()).release, f.model.release);
  const review = { id: prepared.id, revision: prepared.revision, release: prepared.release };
  const denied = await post('/ontology/services/review_branch', review, { Authorization: 'Bearer ' + builderToken });
  assert.equal(denied.status, 403);
  const approved = await reviewerClient.service<{revision:number}>('review_branch', review);
  await reviewerClient.service('merge_branch', { ...review, revision: approved.revision });
  assert.equal((await f.metadata.active()).release, prepared.release);

  const scenario = await builderClient.createScenario({ name: 'Workbench Scenario', requestId: 'workbench-review' });
  const first = await scenario.inspect();
  assert.deepEqual(first.review, { reviewers: [], canInvite: true });
  await assert.rejects(reviewerClient.scenario(scenario.id).inspect(), /unavailable/);
  const invited = await scenario.inviteReviewers(first.revision, [reviewer]);
  const diff = await scenario.inspect();
  assert.equal(diff.revision, invited.revision);
  assert.deepEqual(diff.review, { reviewers: [reviewer], canInvite: true });
  await assert.rejects(scenario.rebase(first.revision), /changed/);
  assert.equal((await scenario.rebase(diff.revision)).revision, diff.revision);
  const offered = await reviewerClient.scenario(scenario.id).inspectReview();
  await reviewerClient.scenario(scenario.id).approveReview(offered.revision, offered.snapshot);
  assert.equal((await reviewerClient.pendingScenarioReviews()).items[0]?.approved, true);
});

test('workbench pages large relationships through the authorized Link query', async () => {
  const buttons = new Map<string, () => Promise<void>>();
  const tables: { headers: string[]; rows: unknown[][] }[] = [];
  const requests: { path: string; input: Record<string, unknown> }[] = [];
  const node = () => createDomNode();
  const activity = (index: number) => ({ ref: { type: 'ScheduledActivity', id: 'activity-' + String(index).padStart(3, '0') },
    revision: 1, properties: { name: 'Activity ' + index } });
  const page = (start: number, length: number) => Array.from({ length }, (_, index) => activity(start + index));
  const context = {
    AbortController,
    performance,
    setTimeout,
    clearTimeout,
    document: { querySelector: (selector: string) => selector === '#ontology-name' ? { ...node(), value: 'Eigos' } : node(), querySelectorAll: () => [] },
    sessionStorage: { getItem: () => null },
    window: { addEventListener() {} },
    uiElement: (tag: string, attributes: Record<string, unknown> = {}, ...children: unknown[]) => {
      const el = { ...node(), textContent: collectText(children), ...attributes };
      if (tag === 'button' && attributes.role === 'tab' && typeof attributes.onclick === 'function') {
        const label = collectText(children[0]).trim();
        if (label) buttons.set(label, attributes.onclick as () => Promise<void>);
      }
      return el;
    },
    uiButton: (label: string, action: () => Promise<void>) => { buttons.set(label, action); return node(); },
    uiTable: (headers: string[], rows: unknown[][]) => { tables.push({ headers, rows }); return node(); },
    uiNode: node,
    uiRequest: async (path: string, input: Record<string, unknown>) => {
      requests.push({ path, input: JSON.parse(JSON.stringify(input ?? {})) });
      if (path === '/ontology/services/object_view') return { properties: ['name'], links: ['activities'] };
      if (path === '/ontology/query') {
        const cursor = (input.query as { cursor?: string }).cursor;
        // A short first page must not end the read; only an empty cursor does.
        if (!cursor) return { items: page(0, 60), cursor: 'page-2' };
        if (cursor === 'page-2') return { items: page(60, 100), cursor: 'page-3' };
        return { items: page(160, 20) };
      }
      return { items: [] };
    },
  };
  const source = await workbenchScripts();
  const workbench = runInNewContext(source + `
    element = uiElement;
    button = uiButton;
    table = uiTable;
    surface = heading = field = empty = modal = uiNode;
    rawFetchJson = uiRequest;
    request = uiRequest;
    ({ state, showObject });
  `, context, workbenchVmOptions);
  workbench.state.ontology = 'Eigos';
  workbench.state.model = {
    objectTypes: ['ScheduleResource', 'ScheduledActivity'].map(apiName =>
      ({ apiName, titleProperty: 'name', properties: { name: { schema: { type: 'string' } } } })),
    linkTypes: [{ apiName: 'ActivityResource', from: { type: 'ScheduledActivity', name: 'resources' },
      to: { type: 'ScheduleResource', name: 'activities' } }],
  };
  const calendar = { type: 'ScheduleResource', id: 'calendar' };
  await workbench.showObject({ ref: calendar, revision: 1, properties: { name: 'Calendar' } }, node());
  await buttons.get('activities')!();
  const deadline = Date.now() + 5000;
  while (!tables.length && Date.now() < deadline) {
    await new Promise(resolve => setImmediate(resolve));
  }
  const link = { type: 'ScheduledActivity', from: { object: calendar, link: 'activities' }, limit: 100 };
  assert.deepEqual(requests.filter(item => item.path === '/ontology/query').map(item => item.input.query),
    [link, { ...link, cursor: 'page-2' }, { ...link, cursor: 'page-3' }]);
  assert(!requests.some(item => item.path === '/ontology/services/follow_links'));
  assert.equal(tables.at(-1)!.rows.length, 180);
});

test('workbench explains blocked historical drafts and creates an empty recovery proposal through the normal lifecycle',async()=>{
  const buttons=new Map<string,()=>Promise<void>>(),tables:{headers:string[];rows:any[][]}[]=[],requests:{path:string;input:any}[]=[];
  const node=()=>createDomNode();
  const source=await workbenchScripts();
  const context={document:{querySelector:(selector:string)=>selector==='#ontology-name'?{...node(),value:'Eigos'}:node(),querySelectorAll:()=>[]},sessionStorage:{getItem:()=>null},window:{addEventListener(){}},
    crypto:{randomUUID:()=>'recovery-request'},uiNode:node,
    uiElement:()=>node(),uiButton:(label:string,action:()=>Promise<void>)=>{buttons.set(label,action);return {label};},
    uiTable:(headers:string[],rows:any[][])=>{tables.push({headers,rows});return node();},
    uiRequest:async(path:string,input:any)=>{
      requests.push({path,input});
      if(path==='/ontology/services/scenario_continuation_sources')return {items:[
        {id:'legacy',name:'Legacy',release:'old-release',revision:4,continuation:{status:'blocked',reason:'incomplete-action-journal'}},
        {id:'ready',name:'Ready',release:'old-release',revision:3,continuation:{status:'ready',reason:null}},
      ]};
      if(path==='/ontology/services/inspect_scenario_continuation')return {id:'legacy',name:'Legacy',revision:4,
        objects:[{ref:{type:'Route',id:'route'},before:{name:null},after:{name:null}}],links:[]};
      if(path==='/ontology/scenarios')return {id:'new-proposal'};
      return {items:[]};
    }};
  const workbench=runInNewContext(source+`
    element=uiElement;button=uiButton;table=uiTable;surface=heading=field=empty=modal=uiNode;
    notice=()=>{};rawFetchJson=uiRequest;request=uiRequest;({state,renderScenarios});`,context,workbenchVmOptions);
  workbench.state.model={objectTypes:[],actionTypes:[]};
  await workbench.renderScenarios();await buttons.get('接续方案')!();
  const choices=tables.find(table=>table.headers[0]==='草稿')!;
  assert.match(choices.rows[0]![2],/记录不完整/);
  assert.equal(choices.rows[0]![3].label,'查看差异并重新提案');
  assert.equal(choices.rows[1]![3].label,'复制为持久方案');
  await buttons.get('查看差异并重新提案')!();
  assert.equal(requests.at(-1)!.path,'/ontology/services/inspect_scenario_continuation');
  assert.equal(requests.some(request=>request.path==='/ontology/services/continue_scenario'),false);
  await buttons.get('新建方案重新提案')!();
  const created=requests.find(request=>request.path==='/ontology/scenarios')!;
  assert.equal(created.input.kind,'persisted');assert.equal(created.input.name,'Legacy（重新提案）');
  assert.equal(created.input.requestId,'recovery-request');
  assert.equal(Object.hasOwn(created.input,'objects'),false);assert.equal(Object.hasOwn(created.input,'reviewers'),false);
  assert.equal(workbench.state.scenario,'new-proposal');
});

test('workbench live stream serves studio modules and emits real-time arrivals on task submission', async () => {
  const f = await fixture(), token = 'workbench-live-token-'.repeat(3);
  const config = readConfig({ DATABASE_URL: process.env.EIGOS_TEST_DATABASE_URL, EIGOS_AUTH_MODE: 'development', EIGOS_DEV_TOKEN: token });
  const server = createApp(config, f.db, f.source).app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  try {
    const htmlRes = await fetch(`${base}/workbench/`);
    assert.equal(htmlRes.status, 200);
    const csp = htmlRes.headers.get('content-security-policy') ?? '';
    assert(csp.includes("default-src 'self'"), 'expected strict default-src CSP');
    assert(!csp.includes('unsafe-eval'), 'CSP must not allow unsafe-eval');
    const scriptDirective = csp.split(';').map(part => part.trim()).find(part => part.startsWith('script-src')) ?? '';
    assert(!scriptDirective.includes('unsafe-inline'), 'script-src must not allow unsafe-inline');
    const html = await htmlRes.text();
    const versionedApp = /src="(\/workbench\/build\/[^"]+\/app\.js)"/.exec(html)?.[1];
    assert(versionedApp, 'expected versioned workbench asset root in HTML');
    const versionedBase = versionedApp.replace(/\/app\.js$/, '');

    for (const asset of ['studio.js', 'command-center.js', 'graph-studio.js', 'schema-graph.js', 'map-studio.js', 'live-engine.js', 'icons.js', 'solution.css']) {
      assert.equal((await fetch(`${base}/workbench/${asset}`)).status, 200);
      assert.equal((await fetch(`${base}${versionedBase}/${asset}`)).status, 200);
    }
    assert.equal((await fetch(`${base}/workbench/tiles/unknown-layer/12/3429/1673`)).status, 400);
    assert.equal((await fetch(`${base}/workbench/tiles/amap-road/25/0/0`)).status, 400);
    assert.equal((await fetch(`${base}/workbench/tiles/amap-road/2/99/0`)).status, 400);
    assert.equal((await fetch(`${base}/workbench/tiles/amap-road/1e1/0/0`)).status, 400);
    assert.equal((await fetch(`${base}/workbench/tiles/amap-road/12/3429/1673`, { headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await fetch(`${base}/workbench/live-snapshot`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
    assert.equal((await fetch(`${base}/workbench/live-stream`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
    assert.equal((await fetch(`${base}/workbench/live-snapshot`, { method: 'POST', headers: { ...headers, Origin: 'https://evil.example' }, body: '{}' })).status, 403);
    assert.equal((await fetch(`${base}/workbench/live-stream`, { method: 'POST', headers: { ...headers, Origin: 'https://evil.example' }, body: '{}' })).status, 403);
    const snapRes = await fetch(`${base}/workbench/live-snapshot`, { method: 'POST', headers, body: JSON.stringify({ ontology: 'Eigos' }) });
    assert.equal(snapRes.status, 200);
    const snap = (await snapRes.json()) as { ontology: string; commit: string; counts: { tasks: number }; events: unknown[] };
    assert.equal(snap.ontology, 'Eigos');
    assert.equal(typeof snap.commit, 'string');
    assert.equal(Array.isArray(snap.events), true);

    const abort = new AbortController();
    const streamRes = await fetch(`${base}/workbench/live-stream`, {
      method: 'POST',
      headers: { ...headers, Accept: 'text/event-stream' },
      body: JSON.stringify({ ontology: 'Eigos' }),
      signal: abort.signal,
    });
    assert.equal(streamRes.status, 200);
    assert(streamRes.headers.get('content-type')?.includes('text/event-stream'));
    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const readUntil = async (needle: string, timeoutMs = 6000) => {
      const deadline = Date.now() + timeoutMs;
      while (!buffer.includes(needle) && Date.now() < deadline) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ value: undefined; done: true }>((resolve) => setTimeout(() => resolve({ value: undefined, done: true }), Math.max(50, deadline - Date.now()))),
        ]);
        if (chunk.done || !chunk.value) break;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      return buffer;
    };

    await readUntil('event: snapshot');
    assert(buffer.includes('event: snapshot'));

    const submitRes = await fetch(`${base}/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ requestId: 'live-stream-task-1', message: '查询实时路况与价格' }),
    });
    assert.equal(submitRes.status, 200);

    await readUntil('event: arrival');
    assert(buffer.includes('event: arrival'));
    abort.abort();
    await reader.cancel().catch(() => {});
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await f.close();
  }
});

test('workbench /workbench/login/start enforces per-IP rate limiting and DoS protection', async () => {
  const f = await fixture();
  const issuerApp = express();
  let deviceRequests = 0;
  issuerApp.post('/oauth/device/code', (_req, res) => {
    deviceRequests++;
    res.json({
      device_code: `dev-${deviceRequests}`,
      user_code: `CODE-${deviceRequests}`,
      verification_uri_complete: `${issuerBase}/activate?user_code=CODE-${deviceRequests}`,
      expires_in: 600,
      interval: 5,
    });
  });
  const issuerServer = issuerApp.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => issuerServer.once('listening', resolve));
  const issuerAddr = issuerServer.address();
  assert(issuerAddr && typeof issuerAddr !== 'string');
  const issuerBase = `http://127.0.0.1:${issuerAddr.port}`;
  const config = readConfig({
    DATABASE_URL: process.env.EIGOS_TEST_DATABASE_URL,
    EIGOS_AUTH_MODE: 'jwt',
    PUBLIC_URL: 'http://127.0.0.1:3000',
    OAUTH_ISSUER: `${issuerBase}/`,
    OAUTH_AUDIENCE: 'https://eigos.example',
    OAUTH_JWKS_URL: `${issuerBase}/.well-known/jwks.json`,
    OAUTH_WORKBENCH_CLIENT_ID: 'workbench-client',
    EIGOS_TRUST_PROXY: '1',
  });
  const server = createApp(config, f.db, f.source, async () => { throw new Error('unused'); }).app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const statuses: number[] = [];
    let retryAfter: string | null = null;
    for (let i = 0; i < 11; i++) {
      const res = await fetch(`${base}/workbench/login/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.77' },
        body: '{}',
      });
      statuses.push(res.status);
      if (res.status === 429) retryAfter = res.headers.get('retry-after');
    }
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(200), 'first 10 login starts succeed within per-IP window');
    assert.equal(statuses[10], 429, '11th login start from same IP is rate limited with 429');
    assert.ok(retryAfter && Number(retryAfter) >= 1, '429 response includes Retry-After header');
    assert.equal(deviceRequests, 10, 'rate-limited request does not reach upstream OAuth device endpoint');

    const otherIp = await fetch(`${base}/workbench/login/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.88' },
      body: '{}',
    });
    assert.equal(otherIp.status, 200, 'per-IP rate limit does not block a different client IP');
  } finally {
    server.closeAllConnections?.();
    issuerServer.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => issuerServer.close(() => resolve()));
    await f.close();
  }
});
