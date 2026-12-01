import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { digest } from '../dist/engine/packages/core/identity.js';
import { solutionOverlaySchema } from '../dist/engine/packages/runtime/solution-packages.js';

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
const [overlayInput, outputTar] = positional;
if (!overlayInput || !outputTar) {
  throw new Error('Usage: node scripts/package-overlay.mjs <overlay.json> <output.tar.gz> [--version=1.0.0]');
}

const version = String(flags.version ?? '1.0.0');
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[A-Za-z0-9.-]+)?$/.test(version)) {
  throw new Error(`Invalid overlay semver version: ${version}`);
}

const rawOverlay = JSON.parse(await readFile(resolve(overlayInput), 'utf8'));
const overlay = solutionOverlaySchema.parse(rawOverlay);
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const foundryManifest = JSON.parse(await readFile('vendor/mdn-foundry/manifest.json', 'utf8'));
const overlayConfigDigest = digest(overlay);

const stage = await mkdtemp(join(tmpdir(), 'eigos-overlay-pkg-'));
try {
  const overlayBytes = Buffer.from(JSON.stringify(overlay, null, 2) + '\n', 'utf8');
  const overlayFileSha256 = createHash('sha256').update(overlayBytes).digest('hex');
  const manifest = {
    format: 'eigos-overlay-v1',
    kind: 'overlay',
    product: `overlay-${overlay.customerId}`,
    customerId: overlay.customerId,
    solutionId: 'eigos',
    version,
    overlayFileSha256,
    overlayConfigDigest,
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
  await writeFile(join(stage, 'overlay.json'), overlayBytes);
  await writeFile(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const outPath = resolve(outputTar);
  await mkdir(dirname(outPath), { recursive: true });
  execFileSync('tar', ['-czf', outPath, '-C', stage, 'manifest.json', 'overlay.json']);
  const archiveDigest = createHash('sha256').update(await readFile(outPath)).digest('hex');
  console.log(JSON.stringify({ archivePath: outPath, archiveDigest, manifest }, null, 2));
} finally {
  await rm(stage, { recursive: true, force: true });
}
