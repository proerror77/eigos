import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const root = fileURLToPath(new URL('../', import.meta.url));

// The engine and client are unpacked into EIGOS's module tree. Both resolve bare
// imports against the consumer's root node_modules, including in a production VM.
export function requiredFoundryDependencies(project) {
  const vendor = join(project, 'vendor/mdn-foundry');
  const manifest = readJson(join(vendor, 'manifest.json'));
  const required = new Map();
  for (const kind of ['engine', 'sdk']) {
    const name = `mdn-foundry-${kind}-${manifest.version}.tgz`;
    const bytes = readFileSync(join(vendor, name));
    if (createHash('sha256').update(bytes).digest('hex') !== manifest.artifacts[name])
      throw new Error('Foundry package checksum mismatch: ' + name);
    const pkg = JSON.parse(execFileSync('tar', ['-xzOf', '-', 'package/package.json'], { input: bytes, encoding: 'utf8' }));
    if (pkg.name !== '@mdn-foundry/' + kind || pkg.version !== manifest.version)
      throw new Error('Foundry package identity mismatch: ' + name);
    for (const [dependency, spec] of Object.entries(pkg.dependencies ?? {})) {
      if (required.has(dependency) && required.get(dependency) !== spec)
        throw new Error(`Foundry packages declare conflicting requirements for ${dependency}`);
      required.set(dependency, spec);
    }
  }
  return required;
}

function missingDependencies(project, required) {
  const pkg = readJson(join(project, 'package.json'));
  const lock = readJson(join(project, 'package-lock.json')).packages;
  return [...required].filter(([name, spec]) => {
    const entry = lock?.['node_modules/' + name];
    return pkg.dependencies?.[name] !== spec || lock?.['']?.dependencies?.[name] !== spec ||
      !entry || entry.dev || (/^\d+\.\d+\.\d+(?:[-+].+)?$/.test(spec) && entry.version !== spec);
  });
}

export function checkFoundryDependencies(project) {
  const missing = missingDependencies(project, requiredFoundryDependencies(project));
  if (missing.length) {
    const names = missing.map(([name, spec]) => name + '@' + spec).join(', ');
    throw new Error('Foundry runtime dependencies need a production lock: ' + names + '. Run npm run foundry:sync-dependencies, then npm ci.');
  }
}

export function syncFoundryDependencies(project) {
  const required = requiredFoundryDependencies(project);
  if (!missingDependencies(project, required).length) return;
  // Resolve against a copy so a failed registry request preserves both original manifests.
  const stage = mkdtempSync(join(tmpdir(), 'eigos-foundry-dependencies-'));
  try {
    const pkg = readJson(join(project, 'package.json'));
    for (const [name, spec] of required) {
      pkg.dependencies[name] = spec;
      if (pkg.devDependencies) delete pkg.devDependencies[name];
    }
    writeFileSync(join(stage, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
    cpSync(join(project, 'package-lock.json'), join(stage, 'package-lock.json'));
    if (existsSync(join(project, '.npmrc'))) cpSync(join(project, '.npmrc'), join(stage, '.npmrc'));
    execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: stage, stdio: 'inherit',
    });
    if (missingDependencies(stage, required).length) throw new Error('npm did not resolve the Foundry runtime dependencies');
    for (const file of ['package-lock.json', 'package.json']) {
      const target = join(project, file);
      const staged = target + '.' + process.pid;
      try {
        cpSync(join(stage, file), staged);
        renameSync(staged, target);
      } finally { rmSync(staged, { force: true }); }
    }
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) syncFoundryDependencies(root);
