import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import * as sdkGenerate from '../dist/packages/sdk/generate.js';
import { Ontology } from '../dist/packages/ontology/model.js';
import { businessDefinition } from '../dist/packages/solutions/eigos/definition.js';

const out = resolve(process.argv[2] ?? 'dist/sdk-packages');
await mkdir(out, { recursive: true });
const lock = JSON.parse(await readFile('vendor/mdn-foundry/manifest.json', 'utf8'));
const client = Object.keys(lock.artifacts).find(file => file.startsWith('mdn-foundry-sdk-'));
if (!client) throw new Error('Missing locked Foundry SDK');
const bytes = await readFile('vendor/mdn-foundry/' + client);
if (createHash('sha256').update(bytes).digest('hex') !== lock.artifacts[client])
  throw new Error('SDK release digest mismatch');
await writeFile(resolve(out, client), bytes);
const pack = (path) =>
  execFileSync('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', out], {
    cwd: path,
    encoding: 'utf8',
  }).trim();
const model = new Ontology(businessDefinition);
const bindings = 'dist/eigos-bindings';
await mkdir(bindings, { recursive: true });
const publication = { id: model.document.id, version: model.document.version, digest: model.digest };
const { js: runtimeText, dts: declarationText } = sdkGenerate.generateOntologyModulePair(
  model.resolvedDocument,
  undefined,
  { publication },
);

await writeFile(bindings + '/index.d.ts', declarationText);
await writeFile(bindings + '/index.js', runtimeText);
await writeFile(
  bindings + '/package.json',
  JSON.stringify(
    {
      name: '@mdn-foundry/eigos',
      version: '0.1.0-def.' + model.digest.slice(0, 12),
      type: 'module',
      exports: { '.': { types: './index.d.ts', import: './index.js' } },
      files: ['index.js', 'index.d.ts'],
    },
    null,
    2,
  ) + '\n',
);
console.log(JSON.stringify({ client, bindings: pack(bindings), publication }));
