import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const COMPONENT_WORLD = 'eigos:function/handler@0.2.0';
const MAX_COMPONENT_BYTES = 16 << 20;

function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq > 0) flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) flags[arg.slice(2)] = argv[++i];
    else flags[arg.slice(2)] = true;
  }
  return { positional, flags };
}

const { positional, flags } = parseFlags(process.argv.slice(2));
const [wasmInput, outputTar] = positional;
const name = flags.name ? String(flags.name) : '';
if (!wasmInput || !outputTar || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name)) {
  throw new Error('Usage: node scripts/package-function.mjs <component.wasm> <output.tar.gz> --name=<fn-name> [--version=1.0.0] [--definition=<fn-def.json>]');
}

const functionDefinition = flags.definition ? JSON.parse(await readFile(resolve(String(flags.definition)), 'utf8')) : null;
if (functionDefinition && functionDefinition.apiName !== name) {
  throw new Error(`Function definition apiName "${functionDefinition.apiName}" does not match --name "${name}"`);
}

const version = String(flags.version ?? '1.0.0');
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[A-Za-z0-9.-]+)?$/.test(version)) {
  throw new Error(`Invalid function semver version: ${version}`);
}

const wasmBytes = await readFile(resolve(wasmInput));
if (wasmBytes.length < 8 || wasmBytes.length > MAX_COMPONENT_BYTES) {
  throw new Error(`WASM component size must be between 8 and ${MAX_COMPONENT_BYTES} bytes`);
}
if (wasmBytes[0] !== 0x00 || wasmBytes[1] !== 0x61 || wasmBytes[2] !== 0x73 || wasmBytes[3] !== 0x6d) {
  throw new Error('Input file does not start with WebAssembly magic bytes (\\0asm)');
}

const wasmSha256 = createHash('sha256').update(wasmBytes).digest('hex');
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const foundryManifest = JSON.parse(await readFile('vendor/mdn-foundry/manifest.json', 'utf8'));

const stage = await mkdtemp(join(tmpdir(), 'eigos-function-pkg-'));
try {
  const manifest = {
    format: 'eigos-function-v1',
    kind: 'function',
    name,
    product: `fn-${name}`,
    solutionId: 'eigos',
    version,
    wasmSha256,
    size: wasmBytes.length,
    world: COMPONENT_WORLD,
    ...(functionDefinition ? { functionDefinition } : {}),
    compatibility: {
      eigos: `>=${pkg.version} <1.0.0`,
      foundry: `>=${foundryManifest.version} <1.0.0`,
      apollo: '>=0.6.0 <1.0.0',
    },
    migration: {
      mode: 'online',
      reversible: true,
    },
  };
  await writeFile(join(stage, 'component.wasm'), wasmBytes);
  await writeFile(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const outPath = resolve(outputTar);
  await mkdir(dirname(outPath), { recursive: true });
  execFileSync('tar', ['-czf', outPath, '-C', stage, 'manifest.json', 'component.wasm']);
  const archiveDigest = createHash('sha256').update(await readFile(outPath)).digest('hex');
  console.log(JSON.stringify({ archivePath: outPath, archiveDigest, manifest }, null, 2));
} finally {
  await rm(stage, { recursive: true, force: true });
}
