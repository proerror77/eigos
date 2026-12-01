import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { grantVmRuntime } from '../packages/solutions/eigos/vm-role.js';
import { digest } from '../packages/core/identity.js';
import { Ontology } from '../packages/ontology/model.js';
import { Access } from '../packages/runtime/access.js';
import { ComponentFunctions } from '../packages/runtime/component-functions.js';
import {
  ComponentPackageApplier,
  createOverlayPackageManifest,
} from '../packages/runtime/component-packages.js';
import { configuredDataConnectionOptions } from '../packages/runtime/data-connections.js';
import { canReuseProjectionInPlace } from '../packages/runtime/metadata.js';
import { openInstallation, checkInstallation } from '../packages/runtime/open-installation.js';
import { installOwnerIsolation } from '../packages/runtime/owner-isolation.js';
import { upgradePublicationStorage } from '../packages/runtime/upgrade.js';
import pg from 'pg';
import { KernelClient } from '../packages/runtime/kernel/client.js';
import { FunctionHostClient } from '../packages/function-host/client.js';
import { eigosInstallation } from '../packages/solutions/eigos/installation.js';
import { eigosApp } from './gateway/app.js';
import { startGateway } from './gateway/start.js';
import { startIndexer } from './indexer/start.js';
import { startWorker } from './worker/start.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const command = process.argv[2];
const validCommands = [
  'install',
  'upgrade',
  'apply-function',
  'apply-overlay',
  'rollback-component',
  'verify',
  'gateway',
  'worker',
  'indexer',
] as const;
if (!command || !(validCommands as readonly string[]).includes(command))
  throw new Error('Choose install, upgrade, apply-function, apply-overlay, rollback-component, verify, gateway, worker or indexer');
const migrationMode = z.enum(['maintenance', 'online']).default('maintenance').parse(process.env.MDN_MIGRATION_MODE);
const instance = z.uuid().parse(process.env.EIGOS_INSTALLATION_ID);
const roleName = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/);
const runtimeRole = roleName.parse(process.env.EIGOS_RUNTIME_ROLE);
const state = process.env.EIGOS_STATE_DIR;
if (!state || !isAbsolute(state))
  throw new Error('Set EIGOS_STATE_DIR to this installation’s private state directory');
for (const variable of [
  'EIGOS_EXTENSION_MODULE',
  'QUERY_DATABASE_URL',
  'EIGOS_KERNEL_URL',
  'EIGOS_FUNCTION_HOST_URL',
])
  if (process.env[variable])
    throw new Error(variable + ' is outside the single-database local-execution VM profile');
const release = JSON.parse(await readFile(join(root, 'release.json'), 'utf8'));
const model = new Ontology(JSON.parse(await readFile(join(root, 'ontology.json'), 'utf8')));
if (
  release.format !== 'eigos-vm-v1' ||
  release.ontology.id !== model.document.id ||
  model.digest !== release.ontology.digest
)
  throw new Error('Installed Ontology differs from the release');
await mkdir(state, { recursive: true, mode: 0o700 });
const receipt = join(state, 'installation.json');
const native = release.native;
if (native) {
  process.env.EIGOS_KERNEL = 'route';
  process.env.EIGOS_KERNEL_BIN = join(root, 'bin/kernel');
  process.env.EIGOS_FUNCTION_HOST_BIN = join(root, 'bin/function-host');
  for (const [key, name] of [
    ['EIGOS_KERNEL_DATA', 'kernel'],
    ['EIGOS_FUNCTION_HOST_DATA', 'functions'],
  ] as const) {
    const path = join(state, command, name);
    await mkdir(path, { recursive: true, mode: 0o700 });
    process.env[key] = path;
  }
} else {
  process.env.EIGOS_KERNEL = 'off';
  delete process.env.EIGOS_KERNEL_BIN;
  delete process.env.EIGOS_FUNCTION_HOST_BIN;
}
const installation = await eigosInstallation();
installation.model = model;
installation.expectedDefinition = model.digest;
installation.runtimeId = (core) => digest([core, release.engine, release.solution]);
process.env.EIGOS_SOURCE_COMMIT = release.source;
if (
  z.enum(['harness', 'actions-only']).default('harness').parse(process.env.EIGOS_MODEL_MODE) === 'actions-only'
) {
  installation.driver = () => ({
    model: 'actions-only',
    async run() {
      throw new Error('Configure the installation model for natural-language tasks');
    },
  });
}

const { db, metadata } = openInstallation(installation);
const isComponentOp =
  command === 'apply-function' || command === 'apply-overlay' || command === 'rollback-component';
const installing = command === 'install' || command === 'upgrade';
const lock = installing || isComponentOp ? await db.pool.connect() : undefined;

async function extractSafePackageDir(inputPath: string): Promise<{ dir: string; archiveDigest: string; cleanup: () => Promise<void> }> {
  const resolved = resolve(inputPath);
  const info = await stat(resolved);
  if (info.isDirectory()) {
    const manifestBytes = await readFile(join(resolved, 'manifest.json')).catch(() => readFile(join(resolved, 'overlay.json')));
    return {
      dir: resolved,
      archiveDigest: createHash('sha256').update(manifestBytes).digest('hex'),
      cleanup: async () => {},
    };
  }
  const archiveBytes = await readFile(resolved);
  const archiveDigest = createHash('sha256').update(archiveBytes).digest('hex');
  const tempDir = await mkdtemp(join(tmpdir(), 'eigos-comp-'));
  try {
    const entries = execFileSync('tar', ['-tzf', resolved], { encoding: 'utf8' })
      .split(/\r?\n/)
      .filter(Boolean);
    for (const entry of entries) {
      if (entry.startsWith('/') || entry.split('/').includes('..')) {
        throw new Error(`Unsafe archive entry rejected: ${entry}`);
      }
    }
    execFileSync('tar', ['-xzf', resolved, '-C', tempDir, '--no-same-owner', '--no-same-permissions']);
    const assertNoSymlinks = async (dir: string) => {
      for (const item of await readdir(dir)) {
        const full = join(dir, item);
        const st = await lstat(full);
        if (st.isSymbolicLink()) throw new Error(`Symlink rejected in component archive: ${item}`);
        if (st.isDirectory()) await assertNoSymlinks(full);
      }
    };
    await assertNoSymlinks(tempDir);
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true });
    throw error;
  }
  return {
    dir: tempDir,
    archiveDigest,
    cleanup: () => rm(tempDir, { recursive: true, force: true }),
  };
}
try {
  if (lock) await lock.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [db.lockKey('vm-install')]);
  const prior = await readFile(receipt, 'utf8')
    .then(JSON.parse)
    .catch((error) => {
      if (error.code !== 'ENOENT' || command !== 'install') throw error;
      return undefined;
    });
  const storage = async () =>
    (
      await db.query(
        `SELECT id,instance,current_database() AS database,current_setting('server_version_num') AS postgres FROM ${db.schema}.storage_identity CROSS JOIN ${db.schema}.vm_installation`,
      )
    ).rows[0]!;
  if (prior) {
    const actual = await storage();
    if (
      prior.instance !== instance ||
      prior.instance !== actual.instance ||
      prior.storage !== actual.id ||
      prior.runtimeRole !== runtimeRole ||
      prior.database !== actual.database
    )
      throw new Error('Database does not match the installation receipt');
  }
  if (installing) {
    const marker = (await db.query('SELECT to_regclass($1) AS id', [db.schema + '.vm_installation'])).rows[0]!.id;
    if (
      marker &&
      !(await db.query(`SELECT 1 FROM ${db.schema}.vm_installation WHERE instance=$1`, [instance])).rowCount
    )
      throw new Error('Database is registered to another installation');
    if (!marker && (await db.query('SELECT to_regclass($1) AS id', [db.schema + '.storage_identity'])).rows[0]!.id)
      throw new Error('Use a fresh installation database');
    if (native) {
      const kernel = await KernelClient.start(process.env.EIGOS_KERNEL_BIN!);
      try {
        if ((await kernel.health()).protocol !== native.kernel.protocol)
          throw new Error('Incompatible Query Kernel');
      } finally {
        await kernel.stop();
      }
      const host = await FunctionHostClient.start(process.env.EIGOS_FUNCTION_HOST_BIN!);
      try {
        const health = await host.health(AbortSignal.timeout(10000));
        if (health.protocol !== native['function-host'].protocol || health.world !== native['function-host'].world)
          throw new Error('Incompatible Function Host');
      } finally {
        await host.stop();
      }
    }
    await db.transaction(async (client) => {
      await db.query(
        `CREATE SCHEMA IF NOT EXISTS ${db.schema};
        CREATE TABLE IF NOT EXISTS ${db.schema}.vm_installation(singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),instance uuid NOT NULL)`,
        [],
        client,
      );
      await db.query(
        `INSERT INTO ${db.schema}.vm_installation(instance) VALUES($1) ON CONFLICT DO NOTHING`,
        [instance],
        client,
      );
    });
    if (command === 'upgrade') {
      await upgradePublicationStorage(db, { mode: migrationMode });
      await installation.upgradeData?.(db, installation.model);
    } else await db.initialize();
    const publisher = { owner: process.env.EIGOS_PUBLISHER_SUBJECT ?? 'deployment', scopes: [] };
    await db.query(
      `INSERT INTO ${db.schema}.resource_grants(subject,resource,permission) VALUES($1,$2,'manage_definition') ON CONFLICT DO NOTHING`,
      [publisher.owner, model.document.id],
    );
    const present = (await db.query(`SELECT release FROM ${db.schema}.ontology WHERE id=$1`, [model.document.id]))
      .rows[0];
    let active = present ? await metadata.get(present.release) : undefined;
    let publishedBase = false;
    if (!active || active.digest !== model.digest || active.runtimeId !== db.runtimeId) {
      if (active && command !== 'upgrade') throw new Error('Use upgrade for an existing publication');
      if (command === 'upgrade' && migrationMode === 'online') {
        if (!active) throw new Error('Online upgrade requires an existing active publication');
        if (active.runtimeId !== db.runtimeId) {
          throw new Error(
            'Online upgrade requires matching runtimeId while existing services are running; re-run with MDN_MIGRATION_MODE=maintenance',
          );
        }
        if (!canReuseProjectionInPlace(active, model)) {
          throw new Error(
            'Online migration requires an in-place compatible Ontology evolution; re-run with MDN_MIGRATION_MODE=maintenance',
          );
        }
        active = await metadata.publish(
          model.document,
          installation.assemble(db),
          await Access.load(db, publisher),
          undefined,
          { online: true },
        );
      } else {
        active = await metadata.publish(model.document, installation.assemble(db), await Access.load(db, publisher));
      }
      publishedBase = true;
    }
    if (command === 'upgrade' && publishedBase) {
      // Reconcile DB component ledger alongside the receipt when a full base upgrade replaces hot-applied components.
      await db.transaction(async (client) => {
        const reg = (
          await db.query(`SELECT to_regclass($1) AS reg`, [`${db.schema}.applied_component_packages`], client)
        ).rows[0]?.reg;
        if (!reg) return;
        const stale = (
          await db.query(
            `SELECT kind, product, version, package_digest, archive_digest, active_release
               FROM ${db.schema}.applied_component_packages
              WHERE ontology = $1`,
            [model.document.id],
            client,
          )
        ).rows;
        for (const row of stale) {
          await db.query(
            `INSERT INTO ${db.schema}.applied_component_history
               (ontology, kind, product, action, version, package_digest, archive_digest, active_release, previous_release, applied_by)
             VALUES ($1, $2, $3, 'rollback', $4, $5, $6, $7, $8, $9)`,
            [
              model.document.id,
              row.kind,
              row.product,
              row.version,
              row.package_digest,
              row.archive_digest,
              active.release,
              row.active_release,
              publisher.owner,
            ],
            client,
          );
        }
        if (stale.length > 0) {
          await db.query(
            `DELETE FROM ${db.schema}.applied_component_packages WHERE ontology = $1`,
            [model.document.id],
            client,
          );
        }
      });
    }
    await installation.afterActivation?.(db, active);
    await installOwnerIsolation(db, { mode: command === 'upgrade' ? migrationMode : 'maintenance' });
    await db.transaction((client) => grantVmRuntime(db, runtimeRole, client));
    if (native) {
      const role = z
        .string()
        .regex(/^[a-z][a-z0-9_]{0,62}$/)
        .parse(process.env.EIGOS_KERNEL_ROLE);
      if (
        !(
          await db.query(
            'SELECT 1 FROM pg_roles WHERE rolname=$1 AND rolcanlogin AND rolbypassrls AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication)',
            [role],
          )
        ).rowCount
      )
        throw new Error('Use a dedicated read-only projection login with BYPASSRLS');
      await db.query(`GRANT USAGE ON SCHEMA ${db.schema} TO "${role}";
        GRANT SELECT ON ${['storage_identity', 'vm_installation', 'objects', 'links', 'releases', 'edit_history', 'link_history', 'change_commits', 'time_series_points', 'scenarios', 'scenario_objects', 'scenario_links', 'organizations', 'organization_members'].map((t) => db.schema + '.' + t).join(',')} TO "${role}"`);
    }
    const actual = await storage();
    const preservedComponents = !publishedBase && prior?.components ? { components: prior.components } : {};
    const preservedDigests = !publishedBase
      ? {
          ...(prior?.functionDigest ? { functionDigest: prior.functionDigest } : {}),
          ...(prior?.overlayDigest ? { overlayDigest: prior.overlayDigest } : {}),
          ...(prior?.overlayConfigDigest ? { overlayConfigDigest: prior.overlayConfigDigest } : {}),
        }
      : {};
    const result = {
      ...release,
      instance,
      runtimeRole,
      kernelRole: native ? process.env.EIGOS_KERNEL_ROLE : undefined,
      storage: actual.id,
      database: actual.database,
      schema: db.schema.slice(1, -1),
      postgres: actual.postgres,
      release: active.release,
      projection: active.projection,
      activeDefinition: active.digest,
      bindings: digest(active.bindings),
      runtime: db.runtimeId,
      migrationMode: command === 'upgrade' ? migrationMode : 'maintenance',
      ...preservedDigests,
      ...preservedComponents,
    };
    // A role can only start after the complete installation has an atomic receipt.
    const temp = receipt + '.' + randomUUID();
    await writeFile(temp, JSON.stringify(result) + '\n', { mode: 0o600 });
    await rename(temp, receipt);
    console.log(JSON.stringify(result));
  } else if (isComponentOp) {
    if (!prior) throw new Error('Component hot-apply requires an existing VM installation receipt');
    if (command === 'apply-function' && !native) {
      throw new Error('apply-function requires a native VM release with bin/function-host');
    }
    const publisher = { owner: process.env.EIGOS_PUBLISHER_SUBJECT ?? 'deployment', scopes: ['ontology:read', 'ontology:write', 'data:read', 'data:write'] };
    const access = await Access.load(db, publisher);
    const bindings = installation.assemble(db);
    const dataConnections = configuredDataConnectionOptions(process.env);
    const componentFunctions = native ? new ComponentFunctions(db) : undefined;
    const applier = new ComponentPackageApplier(db, {
      ...(componentFunctions ? { componentFunctions } : {}),
      ...(dataConnections ? { dataConnections } : {}),
    });
    const existingComponents = { ...(prior.components ?? {}) } as Record<string, Record<string, unknown>>;
    let nextReceipt: Record<string, unknown>;
    if (command === 'apply-function') {
      const pkgArg = process.argv[3];
      if (!pkgArg) throw new Error('Usage: apply-function <package.tar.gz|dir>');
      const pkg = await extractSafePackageDir(pkgArg);
      try {
        const manifest = JSON.parse(await readFile(join(pkg.dir, 'manifest.json'), 'utf8'));
        const wasmPath = resolve(pkg.dir, String(manifest.wasmFile ?? 'function.wasm'));
        if (!wasmPath.startsWith(pkg.dir + '/')) throw new Error('wasmFile escapes package directory');
        const wasmBytes = await readFile(wasmPath);
        const applied = await applier.applyFunctionPackage(metadata, bindings, access, {
          manifest,
          wasmBytes,
          archiveDigest: pkg.archiveDigest,
        });
        const active = await metadata.active(model.document.id);
        await installation.afterActivation?.(db, active);
        existingComponents[applied.product] = {
          kind: 'function',
          version: applied.version,
          packageDigest: applied.packageDigest,
          archiveDigest: pkg.archiveDigest,
          release: applied.release,
          wasmSha256: applied.wasmSha256,
        };
        nextReceipt = {
          ...prior,
          release: active.release,
          projection: active.projection,
          activeDefinition: active.digest,
          bindings: digest(active.bindings),
          functionDigest: pkg.archiveDigest,
          components: existingComponents,
        };
      } finally {
        await pkg.cleanup();
      }
    } else if (command === 'apply-overlay') {
      const pkgArg = process.argv[3];
      if (!pkgArg) throw new Error('Usage: apply-overlay <package.tar.gz|dir>');
      const pkg = await extractSafePackageDir(pkgArg);
      try {
        let manifest: unknown;
        try {
          manifest = JSON.parse(await readFile(join(pkg.dir, 'manifest.json'), 'utf8'));
        } catch {
          const rawOverlay = JSON.parse(await readFile(join(pkg.dir, 'overlay.json'), 'utf8'));
          manifest = createOverlayPackageManifest({
            product: process.env.MDN_PRODUCT_NAME || `${release.solutionId ?? 'eigos'}-overlay-${rawOverlay.customerId}`,
            version: '1.0.0',
            solutionId: release.solutionId ?? 'eigos',
            ontology: model.document.id,
            overlay: rawOverlay,
            compatibility: { foundry: `>=${release.foundry?.version ?? '0.13.0'} <1.0.0` },
          });
        }
        const applied = await applier.applyOverlayPackage(metadata, bindings, access, {
          manifest,
          archiveDigest: pkg.archiveDigest,
        });
        const active = await metadata.active(model.document.id);
        await installation.afterActivation?.(db, active);
        existingComponents[applied.product] = {
          kind: 'overlay',
          version: applied.version,
          packageDigest: applied.packageDigest,
          archiveDigest: pkg.archiveDigest,
          release: applied.release,
          overlayDigest: applied.overlayDigest,
        };
        nextReceipt = {
          ...prior,
          release: active.release,
          projection: active.projection,
          activeDefinition: active.digest,
          bindings: digest(active.bindings),
          overlayDigest: pkg.archiveDigest,
          overlayConfigDigest: applied.overlayDigest,
          components: existingComponents,
        };
      } finally {
        await pkg.cleanup();
      }
    } else {
      const kind = z.enum(['function', 'overlay']).parse(process.argv[3]);
      const product = z.string().min(1).max(64).parse(process.argv[4]);
      await applier.rollbackComponentPackage(metadata, bindings, access, {
        ontology: model.document.id,
        kind,
        product,
      });
      const active = await metadata.active(model.document.id);
      await installation.afterActivation?.(db, active);
      delete existingComponents[product];
      const remainingFns = Object.values(existingComponents).filter((c) => c.kind === 'function');
      const remainingOverlays = Object.values(existingComponents).filter((c) => c.kind === 'overlay');
      const baseNext: Record<string, unknown> = {
        ...prior,
        release: active.release,
        projection: active.projection,
        activeDefinition: active.digest,
        bindings: digest(active.bindings),
        components: existingComponents,
      };
      if (remainingFns.length) {
        baseNext.functionDigest = remainingFns[remainingFns.length - 1]!.archiveDigest;
      } else {
        delete baseNext.functionDigest;
      }
      if (remainingOverlays.length) {
        baseNext.overlayDigest = remainingOverlays[remainingOverlays.length - 1]!.archiveDigest;
        baseNext.overlayConfigDigest = remainingOverlays[remainingOverlays.length - 1]!.overlayDigest;
      } else {
        delete baseNext.overlayDigest;
        delete baseNext.overlayConfigDigest;
      }
      nextReceipt = baseNext;
    }
    const temp = receipt + '.' + randomUUID();
    await writeFile(temp, JSON.stringify(nextReceipt) + '\n', { mode: 0o600 });
    await rename(temp, receipt);
    console.log(JSON.stringify(nextReceipt));
  } else {
    if (prior.activeDefinition && typeof prior.activeDefinition === 'string') {
      installation.expectedDefinition = prior.activeDefinition;
    }
    if (
      (await db.query('SELECT current_user AS role')).rows[0]!.role !== prior.runtimeRole ||
      runtimeRole !== prior.runtimeRole
    )
      throw new Error('Run services using the installed runtime role');
    if (process.env.EIGOS_ENFORCE_OWNER_RLS !== 'true') throw new Error('VM services require owner isolation');
    const active = await metadata.active();
    if (
      prior.release !== active.release ||
      prior.projection !== active.projection ||
      prior.runtime !== db.runtimeId ||
      prior.bindings !== digest(active.bindings)
    )
      throw new Error('Active publication differs from the installation receipt');
    if (native) {
      if (!process.env.EIGOS_KERNEL_DATABASE_URL)
        throw new Error('Configure the private kernel database connection');
      const reader = new pg.Client({
        connectionString: process.env.EIGOS_KERNEL_DATABASE_URL,
        connectionTimeoutMillis: 5000,
      });
      await reader.connect();
      try {
        const {
          rows: [identity],
        } = await reader.query(
          `SELECT id,instance,current_user AS role FROM ${db.schema}.storage_identity CROSS JOIN ${db.schema}.vm_installation`,
        );
        if (identity?.id !== prior.storage || identity.instance !== instance || identity.role !== prior.kernelRole)
          throw new Error('Kernel database does not match the installation receipt');
      } finally {
        await reader.end();
      }
    }
    await checkInstallation(installation, metadata, installation.assemble(db));
    if (command === 'verify') {
      if (native) {
        const kernel = await KernelClient.start(process.env.EIGOS_KERNEL_BIN!);
        try {
          await kernel.load(db, active, process.env.EIGOS_KERNEL_DATABASE_URL!);
          if ((await kernel.health()).projection !== active.projection)
            throw new Error('Kernel loaded another projection');
          await kernel.checkpoint();
        } finally {
          await kernel.stop();
        }
      }
      console.log(JSON.stringify(prior));
    }
  }
} finally {
  if (lock) {
    try {
      await lock.query('SELECT pg_advisory_unlock_all()');
    } finally {
      lock.release();
    }
  }
  await db.close();
}
if (command === 'gateway') await startGateway(installation, eigosApp);
if (command === 'worker') await startWorker(installation);
if (command === 'indexer') await startIndexer(installation);
