import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const vendor = join(root, 'vendor/mdn-apollo');
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Verify and extract the locked MDN-Apollo control plane pack into target (default: dist/apollo). */
export function materializeApollo(target = join(root, 'dist/apollo')) {
  const lock = JSON.parse(readFileSync(join(vendor, 'manifest.json'), 'utf8'));
  const entries = Object.entries(lock.artifacts);
  if (entries.length !== 1) throw new Error('Expected exactly one MDN-Apollo archive in vendor/mdn-apollo/manifest.json');
  const [name, checksum] = entries[0];
  const archive = join(vendor, name);
  if (hash(readFileSync(archive)) !== checksum) {
    throw new Error('MDN-Apollo package checksum mismatch: ' + name);
  }
  const dest = resolve(target);
  mkdirSync(dirname(dest), { recursive: true });
  const stage = mkdtempSync(join(tmpdir(), 'mdn-apollo-'));
  try {
    execFileSync('tar', ['-xzf', archive, '-C', stage]);
    const pkgDir = join(stage, 'package');
    for (const rel of [
      'eigos-rollout',
      'eigos-ssh',
      'adapters/vm/mdn-rollout',
      'adapters/vm/mdn-ssh',
      'kubernetes/mdn-kubernetes',
      'kubernetes/eigos-kubernetes',
    ]) {
      const full = join(pkgDir, rel);
      if (existsSync(full)) chmodSync(full, 0o755);
    }
    rmSync(dest, { recursive: true, force: true });
    try {
      renameSync(pkgDir, dest);
    } catch {
      // Cross-device rename fallback
      mkdirSync(dest, { recursive: true });
      execFileSync('cp', ['-a', pkgDir + '/.', dest]);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return lock;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  materializeApollo(process.argv[2] ? resolve(process.argv[2]) : undefined);
}
