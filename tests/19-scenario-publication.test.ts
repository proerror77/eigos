import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Ontology } from '../packages/ontology/model.js';
import { assembleRuntime } from '../packages/runtime/assembly.js';
import { Database } from '../packages/runtime/database.js';
import { Metadata } from '../packages/runtime/metadata.js';
import { Scenarios } from '../packages/runtime/scenarios.js';
import { Access, businessGrants, setGrants } from '../packages/runtime/access.js';
import { localEmbeddingVersion } from '../packages/runtime/local-embeddings.js';
import { createCapabilities } from '../packages/capabilities/index.js';
import { document, principal, provider } from './fixture.js';

import { readV50, v50Digest } from './fixtures/history/v50.js';

test('the additive v51 Scenario publication retains the exact v50 definition and original Scenario identity', async () => {
  const url = process.env.EIGOS_TEST_DATABASE_URL!;
  const schema = 'eigos_test_' + randomUUID().replaceAll('-', '');
  const db = new Database(url, schema);
  const p = await provider();
  const previous = readV50();
  const previousModel = new Ontology(previous);
  assert.equal(previousModel.digest, v50Digest);
  try {
    await db.initialize();
    const metadata = new Metadata(db);
    await setGrants(db, 'deployment', [{ resource: 'Eigos', permission: 'manage_definition' }]);
    const publisher = await Access.load(db, { owner: 'deployment', scopes: [] });
    // Publish historical v50 using its own runtime function contracts, then upgrade to current release.
    const previousHandlers = new Map(
      previousModel.resolvedDocument.functionTypes.map(fn => [fn.apiName, () => { throw new Error('Historical v50 function'); }]),
    );
    const previousProjections = new Map(
      [...previousModel.sources.keys()].map(name => [name, {
        async assertCurrent() {},
        async apply() { throw new Error('Historical v50 source'); },
      }]),
    );
    const previousRuntime = assembleRuntime(db, previousModel.resolvedDocument.functionTypes, previousHandlers, previousProjections, {
      functions: [localEmbeddingVersion],
    });
    const historic = await metadata.publish(previous, previousRuntime, publisher);
    await setGrants(db, principal.owner, businessGrants(previousModel, db.sandboxEnabled));
    const previousAccess = await Access.load(db, principal);
    const draft = await new Scenarios(db).create(previousAccess, historic, { requestId: 'historic-v50-scenario', name: 'Historic Scenario' });
    const row = () => db.query('SELECT id,owner,release,revision,state FROM ' + db.schema + '.scenarios WHERE id=$1', [draft.id]);
    const original = (await row()).rows;
    const capabilities = createCapabilities(db, async () => p.source);
    const current = await metadata.publish(document, capabilities, publisher);
    assert(Number(current.document.version) >= 51);
    assert.notEqual(current.release, historic.release);
    assert(current.interfaces.has('Scenario'));
    assert(current.actions.has('ApproveAndMergeScenarioReview'));
    assert.deepEqual((await row()).rows, original);
    const fresh = new Metadata(db);
    const history = await fresh.get(historic.release);
    assert.equal(history.document.version, '50');
    assert.equal(history.digest, v50Digest);
    assert.equal(new Ontology(history.document).digest, v50Digest);
    assert.equal(history.interfaces.has('Scenario'), false);
    assert.equal(history.actions.has('ApproveAndMergeScenarioReview'), false);
    assert.equal((await fresh.active()).release, current.release);
  } finally {
    await db.query(`DROP SCHEMA ${db.schema} CASCADE`).catch(() => {});
    await db.close();
    await p.close();
  }
});
