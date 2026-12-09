import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, readdir, writeFile, chmod } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { checkFoundryDependencies } from './foundry-dependencies.mjs';
import { inventory, treeDigest, sha256 } from '../deploy/vm/install.mjs';
import { Ontology } from '../dist/packages/ontology/model.js';
import { assessReleaseMigrationMode } from '../dist/packages/runtime/online-migration.js';
import { businessDefinition } from '../dist/packages/solutions/eigos/definition.js';

checkFoundryDependencies('.');
const foundryManifest = JSON.parse(await readFile('vendor/mdn-foundry/manifest.json', 'utf8'));
const builtEngine = JSON.parse(await readFile('dist/engine/package.json', 'utf8'));
if (builtEngine.name !== '@mdn-foundry/engine' || builtEngine.version !== foundryManifest.version)
  throw new Error('Rebuild the pinned Foundry engine with npm run build before packaging the VM');
const rawArgs = process.argv.slice(2);
let baselineFile = process.env.EIGOS_BASELINE_ONTOLOGY;
let baselineReleaseFile = process.env.EIGOS_BASELINE_RELEASE;
const positional = [];
for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === '--baseline' && rawArgs[i + 1]) {
    baselineFile = rawArgs[++i];
  } else if (rawArgs[i] === '--baseline-release' && rawArgs[i + 1]) {
    baselineReleaseFile = rawArgs[++i];
  } else {
    positional.push(rawArgs[i]);
  }
}
const [destination, definitionFile] = positional;
const root = resolve(destination ?? 'dist/vm');
await mkdir(root); // Fresh output only.
const core = join(root, 'engine'),
  solution = join(root, 'solution');
await cp('dist/engine', core, { recursive: true });
for (const name of ['package.json', 'package-lock.json', '.npmrc']) await cp(name, join(core, name));
// The installed VM already contains its locked compiled modules.
const runtimePackage = JSON.parse(await readFile(join(core,'package.json'),'utf8'));
delete runtimePackage.scripts.postinstall;
delete runtimePackage.scripts['foundry:sync-dependencies'];
await writeFile(join(core,'package.json'),JSON.stringify(runtimePackage)+'\n');
const common = await inventory(core);
for (const dir of ['apps', 'packages']) {
  // The compiled EIGOS entry and trusted connectors resolve shared modules in the installed Engine.
  for (const entry of await readdir('dist/' + dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name).slice('dist/'.length);
    if (path in common) {
      if (sha256(await readFile(join('dist', path))) !== common[path])
        throw new Error('Business build differs from shared Engine: ' + path);
      continue;
    }
    if (path.startsWith('packages/function-test/')) continue;
    await mkdir(dirname(join(solution, path)), { recursive: true });
    await cp(join('dist', path), join(solution, path));
  }
}
const model = new Ontology(
  definitionFile ? JSON.parse(await readFile(definitionFile, 'utf8')) : businessDefinition,
);
if (model.document.id !== 'Eigos') throw new Error('EIGOS registration requires its Eigos definition');
await writeFile(join(solution, 'ontology.json'), JSON.stringify(model.document) + '\n');
const native = {};
async function kernelProtocol() {
  for (const file of ['kernel/src/types.rs', 'kernel/src/main.rs']) {
    const source = await readFile(file, 'utf8').catch(() => '');
    const version = /^(?:pub\s+)?const PROTOCOL: u32 = ([0-9]+);$/m.exec(source);
    if (version) return Number(version[1]);
  }
  throw new Error('Missing protocol declaration in the pinned query kernel source');
}
async function functionHostProtocol() {
  const source = await readFile('function-host/src/main.rs', 'utf8');
  const version = /^(?:pub\s+)?const PROTOCOL: u32 = ([0-9]+);$/m.exec(source);
  if (!version) throw new Error('Missing protocol declaration in the pinned function host source');
  return Number(version[1]);
}
for (const [name, variable] of [
  ['kernel', 'EIGOS_KERNEL_BIN'],
  ['function-host', 'EIGOS_FUNCTION_HOST_BIN'],
]) {
  const binary = process.env[variable];
  if (binary) {
    await mkdir(join(core, 'bin'), { recursive: true });
    await cp(binary, join(core, 'bin', name));
    await chmod(join(core, 'bin', name), 0o755);
    native[name] = {
      sha256: sha256(await readFile(binary)),
      protocol: name === 'function-host' ? await functionHostProtocol() : await kernelProtocol(),
      ...(name === 'function-host' ? { world: 'eigos:function/handler@0.2.0' } : {}),
    };
  }
}
if (Object.keys(native).length === 1) throw new Error('Supply both native binaries for the native VM profile');
const engineDigest = treeDigest(await inventory(core));
const solutionDigest = treeDigest(await inventory(solution));
let migration = {
  mode: 'maintenance',
  reversible: false,
  minFromVersion: '0.1.0',
};
if (baselineFile) {
  const baselineDoc = JSON.parse(await readFile(baselineFile, 'utf8'));
  const assessment = assessReleaseMigrationMode({
    baseline: new Ontology(baselineDoc),
    candidate: model,
  });
  const reasons = [...assessment.reasons];
  let mode = assessment.mode;
  let reversible = assessment.reversible;
  if (baselineReleaseFile) {
    const baselineRelease = JSON.parse(await readFile(baselineReleaseFile, 'utf8'));
    if (baselineRelease.engine !== engineDigest || baselineRelease.solution !== solutionDigest) {
      mode = 'maintenance';
      reversible = false;
      reasons.push('Runtime implementation digest (engine/solution) changed; online upgrade requires matching runtimeId or maintenance window');
    }
  }
  migration = {
    mode,
    reversible,
    minFromVersion: '0.1.0',
    ...(reasons.length ? { reasons } : {}),
  };
}
const release = {
  format: 'eigos-vm-v1',
  solutionId: 'eigos',
  solutionVersion: runtimePackage.version,
  foundry: foundryManifest,
  source: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  platform: process.platform + '-' + process.arch,
  native: Object.keys(native).length ? native : null,
  engine: engineDigest,
  solution: solutionDigest,
  ontology: { id: model.document.id, version: model.document.version, digest: model.digest },
  compatibility: {
    foundry: `>=${foundryManifest.version} <1.0.0`,
    node: runtimePackage.engines?.node ?? '>=22.13.0',
    postgres: '>=17.0.0',
    apollo: '>=0.6.2 <1.0.0',
  },
  migration,
};
await writeFile(join(root, 'release.json'), JSON.stringify(release, null, 2) + '\n');
await cp('deploy/vm/install.mjs', join(root, 'install.mjs'));
await cp('deploy/vm/eigos@.service', join(root, 'eigos@.service'));
await cp('deploy/vm/eigos-ml-compute.service', join(root, 'eigos-ml-compute.service'));
await cp('docs/guides/installed-engine.md', join(root, 'INSTALL.md'));
console.log(JSON.stringify(release));
