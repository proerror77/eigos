import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createFunctionPackageManifest,
  createOverlayPackageManifest,
} from '../dist/packages/runtime/component-packages.js';

/**
 * Packages an independent WASM Function (`mdn-function-v1`) or Customer Overlay (`mdn-overlay-v1`)
 * small archive for Apollo multi-component `apply_plan` zero-downtime hot-apply delivery.
 *
 * Usage:
 *   node scripts/package-component.mjs function \
 *     --product <slug> --version <semver> --wasm <file.wasm> --functions <functions.json> --out <out.tar.gz> [--ontology Eigos]
 *   node scripts/package-component.mjs overlay \
 *     --product <slug> --version <semver> --overlay <overlay.json> --out <out.tar.gz> [--solution eigos] [--ontology Eigos]
 */

function parseFlags(argv) {
  const kind = argv[0];
  if (kind !== 'function' && kind !== 'overlay') {
    throw new Error('Usage: node scripts/package-component.mjs <function|overlay> --product <slug> --version <semver> ... --out <file.tar.gz>');
  }
  const flags = {};
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--') || i + 1 >= argv.length) {
      throw new Error(`Invalid argument: ${arg}`);
    }
    flags[arg.slice(2)] = argv[++i];
  }
  return { kind, flags };
}

const { kind, flags } = parseFlags(process.argv.slice(2));
const product = flags.product;
const version = flags.version;
const outFile = flags.out ? resolve(flags.out) : undefined;
const ontology = flags.ontology ?? 'Eigos';
const solutionId = flags.solution ?? 'eigos';
if (!product || !version || !outFile) {
  throw new Error('Required flags: --product, --version, --out');
}

const foundryManifest = JSON.parse(await readFile('vendor/mdn-foundry/manifest.json', 'utf8'));
const compatibility = {
  foundry: `>=${foundryManifest.version} <1.0.0`,
  apollo: '>=0.6.0 <1.0.0',
};

const stage = await mkdtemp(join(tmpdir(), `eigos-pkg-${kind}-`));
try {
  let manifest;
  if (kind === 'function') {
    if (!flags.wasm || !flags.functions) {
      throw new Error('Function package requires --wasm <file.wasm> and --functions <functions.json>');
    }
    const wasmSrc = resolve(flags.wasm);
    const wasmBytes = await readFile(wasmSrc);
    const wasmFile = basename(wasmSrc).endsWith('.wasm') ? basename(wasmSrc) : 'function.wasm';
    const wasmSha256 = createHash('sha256').update(wasmBytes).digest('hex');
    const functions = JSON.parse(await readFile(resolve(flags.functions), 'utf8'));
    manifest = createFunctionPackageManifest({
      product,
      version,
      ontology,
      wasmFile,
      wasmSha256,
      functions,
      compatibility,
    });
    await cp(wasmSrc, join(stage, wasmFile));
    await writeFile(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  } else {
    if (!flags.overlay) {
      throw new Error('Overlay package requires --overlay <overlay.json>');
    }
    const overlay = JSON.parse(await readFile(resolve(flags.overlay), 'utf8'));
    manifest = createOverlayPackageManifest({
      product,
      version,
      solutionId,
      ontology,
      overlay,
      compatibility,
    });
    await writeFile(join(stage, 'overlay.json'), JSON.stringify(manifest.overlay, null, 2) + '\n');
    await writeFile(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  }

  await mkdir(dirname(outFile), { recursive: true });
  execFileSync('tar', ['-czf', outFile, '-C', stage, '.']);
  const archiveDigest = createHash('sha256').update(await readFile(outFile)).digest('hex');
  await writeFile(
    outFile + '.manifest.json',
    JSON.stringify({ ...manifest, archiveDigest }, null, 2) + '\n',
  );
  console.log(
    JSON.stringify({
      format: manifest.format,
      kind: manifest.kind,
      product: manifest.product,
      version: manifest.version,
      packageDigest: manifest.packageDigest,
      archiveDigest,
      archivePath: outFile,
      migration: manifest.migration,
      compatibility: manifest.compatibility,
    }),
  );
} finally {
  await rm(stage, { recursive: true, force: true });
}
