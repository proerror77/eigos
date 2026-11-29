import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentChunkType, documentType } from '../packages/ontology/documents.js';
import { Access, businessGrants, setGrants } from '../packages/runtime/access.js';
import { evaluateWithKernel, KernelClient, queryWithKernel } from '../packages/runtime/kernel/client.js';
import { ObjectSets } from '../packages/runtime/object-sets.js';
import { Objects, querySchema } from '../packages/runtime/objects.js';
import { ObservationInterests } from '../packages/runtime/observation-interests.js';
import { SemanticIndexer } from '../packages/runtime/semantic-indexer.js';
import { ontologyServices } from '../packages/runtime/services.js';
import { fixture, principal } from './fixture.js';

const binary = process.env.EIGOS_KERNEL_BIN;
const planFields = (id: string, duration: number, state: 'prepared' | 'confirmed' = 'prepared') => ({
  id,
  name: 'Planning ' + id,
  state,
  start: '2026-11-20T01:00:00Z',
  end: '2026-11-20T03:00:00Z',
  timeZone: 'Asia/Shanghai',
  durationMinutes: duration,
});

function synthEmbed(text: string): number[] {
  const lower = text.toLowerCase();
  const vec = [
    lower.includes('airport') ? 1 : 0.05,
    lower.includes('coffee') ? 1 : 0.05,
    lower.includes('station') ? 1 : 0.05,
    (text.length % 11) * 0.03 + 0.05,
  ];
  const norm = Math.hypot(...vec);
  return vec.map(v => v / norm);
}

test('EIGOS Wave 1 P2: Funnel 05.4 services (semantic_enable_auto_index, change_consumer_lag, SemanticIndexer, ObservationInterests) work on live Eigos Ontology', async () => {
  const embedDef = {
    apiName: 'embedPlaceSynthetic',
    description: 'Synthetic EIGOS place embedder',
    version: '1',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
    returns: { type: 'array', items: { type: 'number' } },
  };
  const customDoc = structuredClone((await import('../packages/ontology/definition.js')).businessDefinition);
  customDoc.functionTypes.push(embedDef);
  const f = await fixture(undefined, undefined, undefined, customDoc, undefined, {
    functions: [{
      definition: embedDef,
      implementationId: 'eigos-wave1-synth-embed-v1',
      handler: async (input: unknown) => synthEmbed((input as { text: string }).text),
    }],
  });
  try {
    await setGrants(f.db, principal.owner, [
      ...businessGrants(f.model),
      { resource: 'Eigos', permission: 'manage_definition' },
      { resource: 'Eigos/function/embedPlaceSynthetic', permission: 'execute_function' },
    ]);
    const access = await Access.load(f.db, principal);
    const graph = new Objects(f.db, f.model, access);
    const services = ontologyServices(f.db, f.metadata, f.capabilities, f.capabilities.functions, f.capabilities.effects, f.capabilities.actions);

    await graph.create({ type: 'Place', id: 'p-airport' }, {
      id: 'p-airport', name: 'Pudong Airport Terminal', city: 'Shanghai', address: 'Airport Rd',
      coordinates: { lat: 31.14, lng: 121.8 }, coordinateSystem: 'GCJ02', sourceBinding: 'fixture', observedAt: new Date().toISOString(),
    });
    await services.get('semantic_configure')!.invoke(principal, {
      name: 'PlaceNames', type: 'Place', property: 'name', embeddingFunction: 'embedPlaceSynthetic', dimensions: 4,
    });
    const auto = await services.get('semantic_enable_auto_index')!.invoke(principal, { name: 'PlaceNames', backfill: true }) as { backfillPending: boolean };
    assert.equal(auto.backfillPending, true);

    const indexer = new SemanticIndexer(f.db, f.metadata, f.capabilities.functions);
    assert.equal(await indexer.scanOne(true), true, 'backfills existing Place');

    // Create new Place and check lag via service before incremental scan.
    await graph.create({ type: 'Place', id: 'p-coffee' }, {
      id: 'p-coffee', name: 'Specialty Coffee Roastery', city: 'Shanghai', address: 'West Nanjing Rd',
      coordinates: { lat: 31.23, lng: 121.45 }, coordinateSystem: 'GCJ02', sourceBinding: 'fixture', observedAt: new Date().toISOString(),
    });
    const lag = await services.get('change_consumer_lag')!.invoke(principal, {}) as { latestCommit: string; consumers: { kind: string; id: string; lagCommits: number }[] };
    const idxLag = lag.consumers.find(c => c.kind === 'semantic_index' && c.id === 'PlaceNames');
    assert(idxLag && idxLag.lagCommits >= 1, 'change_consumer_lag exposes semantic_index lag');

    assert.equal(await indexer.scanOne(true), true, 'incrementally indexes new Place');
    const search = await services.get('semantic_search')!.invoke(principal, { name: 'PlaceNames', text: 'coffee', limit: 2 }) as { items: { object: { ref: { id: string } } }[] };
    assert.equal(search.items[0]?.object.ref.id, 'p-coffee');

    // Pause auto-index cleanly via service.
    const paused = await services.get('semantic_disable_auto_index')!.invoke(principal, { name: 'PlaceNames' }) as { state: string };
    assert.equal(paused.state, 'paused');

    // Verify ObservationInterests Funnel 05.4 acceleration on SchedulePlan + SchedulePlanStateLog.
    const plan = { type: 'SchedulePlan', id: 'obs-plan-1' };
    await graph.create(plan, planFields(plan.id, 45, 'prepared'));
    const observations = new ObservationInterests(f.db, f.metadata);
    const interest = await observations.start(access, f.model, {
      requestId: 'eigos-watch-plan',
      object: plan,
      deadline: new Date(Date.now() + 3600_000).toISOString(),
      phases: [{ name: 'wait-confirmed', process: 'SchedulePlanStateLog', wait: { maxSilenceSeconds: 600 }, complete: ['confirmed'] }],
    });
    const future = new Date(Date.now() + 300_000);
    await f.db.query(`UPDATE ${f.db.schema}.observation_interests SET next_scan=$2, watch_scan=NULL WHERE id=$1`, [interest.id, future]);
    const rev = (await graph.readStored(plan)).revision;
    await graph.edit(plan, rev, { state: 'confirmed' });
    assert.equal(await observations.scanCommittedChanges(true), true);
    const updated = (await f.db.query<{ next_scan: Date }>(`SELECT next_scan FROM ${f.db.schema}.observation_interests WHERE id=$1`, [interest.id])).rows[0]!;
    assert(updated.next_scan.getTime() <= Date.now() + 1000, 'SchedulePlan transition wakes observation immediately');
  } finally { await f.close(); }
});

test('EIGOS Wave 1 P5A: Query Kernel Protocol v3 evaluates live EIGOS OperationalDocumentChunk and SchedulePlanStateLog with exact parity', { skip: !binary }, async () => {
  const f = await fixture();
  let kernel: KernelClient | undefined;
  try {
    const graph = new Objects(f.db, f.model, f.access);
    const plan = { type: 'SchedulePlan', id: 'kernel-plan-1' };
    await graph.create(plan, planFields(plan.id, 30, 'prepared'));
    await f.capabilities.actions.apply(f.access, f.model, 'RegisterSchedulePlanDocument', {
      plan, documentKey: 'ops-runbook', edition: '1', name: 'Ops Runbook', mediaType: 'text/plain',
      sourceRef: 'runbooks/ops-1.txt', contentSha256: 'a'.repeat(64), extractedText: 'Check route telemetry before dispatch.',
    }, 'kernel-doc-1');

    kernel = await KernelClient.start(binary!);
    assert(((await kernel.health()).protocol ?? 0) >= 3);
    await kernel.load(f.db, f.model, process.env.EIGOS_TEST_DATABASE_URL!);

    const sets = new ObjectSets(f.db, 10000, { mode: 'off', registry: { kernelFor: async () => undefined } });
    // 1. OperationalDocumentChunk through Kernel v3
    const chunkSet = { op: 'query' as const, query: { type: documentChunkType } };
    const kChunks = await evaluateWithKernel(kernel, f.model, f.access, graph, { set: chunkSet, limit: 50 });
    const rChunks = await sets.evaluate(f.access, f.model, { set: chunkSet, limit: 50 });
    assert(kChunks && kChunks.total >= 1, 'OperationalDocumentChunk runs on Kernel v3');
    assert.deepEqual(kChunks.items.map(i => i.ref), rChunks.items.map(i => i.ref));

    // 2. SchedulePlanStateLog initial load + incremental catch_up
    const logSet = { op: 'query' as const, query: { type: 'SchedulePlanStateLog' } };
    const kLogs1 = await evaluateWithKernel(kernel, f.model, f.access, graph, { set: logSet, limit: 50 });
    const rLogs1 = await sets.evaluate(f.access, f.model, { set: logSet, limit: 50 });
    assert(kLogs1 && kLogs1.total >= 1, 'SchedulePlanStateLog runs on Kernel v3');
    assert.deepEqual(kLogs1.items.map(i => i.ref), rLogs1.items.map(i => i.ref));

    const rev1 = (await graph.readStored(plan)).revision;
    await graph.edit(plan, rev1, { state: 'confirmed' });
    const kLogs2 = await queryWithKernel(kernel, f.model, f.access, graph, {
      query: querySchema.parse({ type: 'SchedulePlanStateLog', where: { newState: 'confirmed' }, orderBy: [{ property: 'sequence', direction: 'desc' }], limit: 10 }),
      offset: 0,
    });
    assert(kLogs2 && kLogs2.total === 1 && kLogs2.items[0]?.properties.processId === plan.id, 'incremental SchedulePlanStateLog catch_up matches');

    // 3. Parent OperationalDocumentVersion policy hides its chunks in Kernel v3 too
    await f.db.query(`INSERT INTO ${f.db.schema}.object_policies(ontology,type,policy) VALUES('Eigos',$1,$2)`, [
      documentType,
      { properties: { extractedText: { all: [{ op: 'equals', property: 'edition', value: '999' }], any: [] } } },
    ]);
    const restrictedAccess = await Access.load(f.db, principal);
    const kHidden = await evaluateWithKernel(kernel, f.model, restrictedAccess, new Objects(f.db, f.model, restrictedAccess), { set: chunkSet, limit: 50 });
    assert(kHidden && kHidden.total === 0, 'parent extractedText policy filters OperationalDocumentChunk in Kernel v3');
  } finally {
    await kernel?.stop();
    await f.close();
  }
});
