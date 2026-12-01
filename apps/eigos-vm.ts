import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { grantVmRuntime } from '../packages/solutions/eigos/vm-role.js';
import { Conflict, digest } from '../packages/core/identity.js';
import { Ontology } from '../packages/ontology/model.js';
import { Access } from '../packages/runtime/access.js';
import { CandidateBundles } from '../packages/runtime/candidate-bundles.js';
import { componentWorld, initializeFunctionArtifacts } from '../packages/runtime/component-functions.js';
import { DataConnections } from '../packages/runtime/data-connections.js';
import { openInstallation, checkInstallation } from '../packages/runtime/open-installation.js';
import { installOwnerIsolation } from '../packages/runtime/owner-isolation.js';
import {
  initializeSolutionPackages,
  packageSolution,
  resolveSolutionForCustomer,
  solutionOverlaySchema,
} from '../packages/runtime/solution-packages.js';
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
if (!command || !['install', 'upgrade', 'apply-overlay', 'apply-function', 'verify', 'gateway', 'worker', 'indexer'].includes(command))
  throw new Error('Choose install, upgrade, apply-overlay, apply-function, verify, gateway, worker or indexer');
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
const installing = command === 'install' || command === 'upgrade';
const hotApplying = command === 'apply-overlay' || command === 'apply-function';
const lock = installing || hotApplying ? await db.pool.connect() : undefined;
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
  if (hotApplying) {
    if (!prior) throw new Error('Install the base solution before applying hot packages');
    const bundlePath = process.argv[3];
    if (!bundlePath || !isAbsolute(bundlePath)) {
      throw new Error(`${command} requires an absolute path to the verified small-package tarball`);
    }
    const bundleBytes = await readFile(bundlePath);
    const archiveDigest = createHash('sha256').update(bundleBytes).digest('hex');
    const stageDir = await mkdtemp(join(tmpdir(), 'eigos-hot-pkg-'));
    try {
      execFileSync('tar', ['-xzf', bundlePath, '-C', stageDir, '--no-same-owner']);
      const manifest = JSON.parse(await readFile(join(stageDir, 'manifest.json'), 'utf8'));
      const expectedKind = command === 'apply-overlay' ? 'overlay' : 'function';
      const expectedFormat = command === 'apply-overlay' ? 'eigos-overlay-v1' : 'eigos-function-v1';
      if (manifest.format !== expectedFormat || manifest.kind !== expectedKind) {
        throw new Error(`Invalid hot-package manifest: expected ${expectedFormat} (${expectedKind})`);
      }
      const publisher = { owner: process.env.EIGOS_PUBLISHER_SUBJECT ?? 'deployment', scopes: [] };
      for (const perm of ['manage_definition', 'edit_definition', 'ingest_source']) {
        await db.query(
          `INSERT INTO ${db.schema}.resource_grants(subject,resource,permission) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
          [publisher.owner, model.document.id, perm],
        );
      }
      const publisherAccess = await Access.load(db, publisher);
      const currentActive = await metadata.active();
      const nextComponents: Record<string, unknown> = { ...(prior.components ?? {}) };
      const updatedReceipt: Record<string, unknown> = { ...prior };
      let activated = currentActive;

      if (command === 'apply-overlay') {
        const rawOverlayBytes = await readFile(join(stageDir, 'overlay.json'));
        const overlaySha = createHash('sha256').update(rawOverlayBytes).digest('hex');
        if (overlaySha !== manifest.overlayFileSha256) {
          throw new Error('Overlay payload SHA-256 mismatch');
        }
        const validatedOverlay = solutionOverlaySchema.parse(JSON.parse(rawOverlayBytes.toString('utf8')));
        const configDigest = digest(validatedOverlay);
        if (configDigest !== manifest.overlayConfigDigest) {
          throw new Error('Overlay config digest mismatch');
        }
        // Activate overlay through Foundry's native SolutionPackage + Metadata + DataConnections + CandidateBundles contract.
        const currentDoc = currentActive.document;
        const basePkg = packageSolution({
          solutionId: 'eigos',
          version: release.solutionVersion,
          description: 'EIGOS published solution package',
          ontologyPackage: {
            format: 'eigos-ontology-package-v1',
            ontology: currentDoc.id,
            version: currentDoc.version,
            digest: currentActive.digest,
            document: currentDoc,
          },
          parameters: Object.entries(validatedOverlay.parameters).map(([paramName, paramVal]) => ({
            name: paramName,
            kind: typeof paramVal === 'number' ? 'number' : typeof paramVal === 'boolean' ? 'boolean' : 'string',
            required: false,
            description: `Customer overlay parameter ${paramName}`,
          })),
          pipelineTemplates: [],
          requiredPolicies: [],
          views: [],
        });
        const resolved = resolveSolutionForCustomer(basePkg, validatedOverlay);
        if (resolved.resolvedOntologyDigest !== currentActive.digest) {
          activated = await metadata.publish(resolved.resolvedDocument, installation.assemble(db), publisherAccess);
          await installation.afterActivation?.(db, activated);
          await publisherAccess.refresh();
        }
        if (resolved.dataConnections.length > 0) {
          const dataConnections = new DataConnections(db);
          for (const connSpec of resolved.dataConnections) {
            await dataConnections.register(publisherAccess, activated, connSpec);
          }
        }
        if (resolved.requiredPolicies.length > 0) {
          const bundles = new CandidateBundles(db);
          await bundles.setPolicy(publisherAccess, activated, {
            requiredPolicies: resolved.requiredPolicies.map((p) =>
              p.evaluatorKind ? { policy: p.policy, evaluatorKind: p.evaluatorKind } : p.policy,
            ),
          });
        }
        // Record immutable solution_installations row in Foundry's native table.
        await initializeSolutionPackages(db);
        const nextSeq = Number(
          (
            await db.query<{ next_seq: string }>(
              `SELECT COALESCE(MAX(sequence), 0) + 1 AS next_seq FROM ${db.schema}.solution_installations
               WHERE owner=$1 AND customer_id=$2 AND solution_id=$3`,
              [publisher.owner, validatedOverlay.customerId, 'eigos'],
            )
          ).rows[0]!.next_seq,
        );
        await db.transaction(async (client) => {
          await db.query(
            `UPDATE ${db.schema}.solution_installations SET state='superseded'
             WHERE owner=$1 AND customer_id=$2 AND solution_id=$3 AND state='installed'`,
            [publisher.owner, validatedOverlay.customerId, 'eigos'],
            client,
          );
          await db.query(
            `INSERT INTO ${db.schema}.solution_installations (
               id, sequence, owner, customer_id, ontology, solution_id, solution_version,
               package_digest, overlay_digest, solution_config_digest, ontology_release,
               bundle_digest, state, details, installed_by
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NULL,'installed',$12::jsonb,$13)`,
            [
              randomUUID(),
              nextSeq,
              publisher.owner,
              validatedOverlay.customerId,
              activated.document.id,
              'eigos',
              release.solutionVersion,
              resolved.packageDigest,
              resolved.overlayDigest,
              resolved.solutionConfigDigest,
              activated.release,
              JSON.stringify({
                parameters: resolved.resolvedParameters,
                connectionNames: resolved.dataConnections.map((c) => c.name),
                pipelines: {},
                views: resolved.views,
              }),
              publisher.owner,
            ],
            client,
          );
        });
        updatedReceipt.overlayDigest = archiveDigest;
        updatedReceipt.overlayConfigDigest = configDigest;
        nextComponents[manifest.product] = {
          version: manifest.version,
          archiveDigest,
          overlayConfigDigest: configDigest,
          kind: 'overlay',
        };
      } else {
        if (manifest.world !== componentWorld) {
          throw new Error(`Unsupported WASM component world: ${manifest.world} (expected ${componentWorld})`);
        }
        const wasmBytes = await readFile(join(stageDir, 'component.wasm'));
        if (wasmBytes.length < 8 || wasmBytes[0] !== 0x00 || wasmBytes[1] !== 0x61 || wasmBytes[2] !== 0x73 || wasmBytes[3] !== 0x6d) {
          throw new Error('Invalid WebAssembly component magic bytes');
        }
        const wasmSha = createHash('sha256').update(wasmBytes).digest('hex');
        if (wasmSha !== manifest.wasmSha256) {
          throw new Error('WASM component SHA-256 mismatch');
        }
        if (native && process.env.EIGOS_FUNCTION_HOST_BIN) {
          const host = await FunctionHostClient.start(process.env.EIGOS_FUNCTION_HOST_BIN);
          try {
            await host.upload(new Uint8Array(wasmBytes));
          } finally {
            await host.stop();
          }
        }
        await initializeFunctionArtifacts(db);
        const uploadedBy = process.env.EIGOS_PUBLISHER_SUBJECT ?? 'apollo-hot-deploy';
        await db.query(
          `INSERT INTO ${db.schema}.function_artifacts (sha256, bytes, size, world, uploaded_by)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (sha256) DO NOTHING`,
          [wasmSha, wasmBytes, wasmBytes.length, componentWorld, uploadedBy],
        );
        // Bind and publish the new WASM SHA-256 through Foundry's Metadata.publish() so live callers invoke it immediately.
        const nextDoc = structuredClone(currentActive.document);
        const existingIdx = nextDoc.functionTypes.findIndex((fn) => fn.apiName === manifest.name);
        if (existingIdx >= 0) {
          const existingFn = nextDoc.functionTypes[existingIdx]!;
          nextDoc.functionTypes[existingIdx] = {
            ...existingFn,
            implementation: {
              ...(existingFn.implementation ?? {
                kind: 'component' as const,
                limits: { fuel: 5_000_000, memoryMb: 16, deadlineMs: 5000, inputBytes: 65536, outputBytes: 65536 },
              }),
              kind: 'component' as const,
              sha256: wasmSha,
            },
          };
        } else if (manifest.functionDefinition && manifest.functionDefinition.apiName === manifest.name) {
          nextDoc.functionTypes.push({
            ...manifest.functionDefinition,
            implementation: {
              ...(manifest.functionDefinition.implementation ?? {
                kind: 'component' as const,
                limits: { fuel: 5_000_000, memoryMb: 16, deadlineMs: 5000, inputBytes: 65536, outputBytes: 65536 },
              }),
              kind: 'component' as const,
              sha256: wasmSha,
            },
          });
        } else {
          throw new Error(
            `Function "${manifest.name}" is not declared in active Ontology and manifest.functionDefinition was not provided`,
          );
        }
        activated = await metadata.publish(nextDoc, installation.assemble(db), publisherAccess);
        await installation.afterActivation?.(db, activated);
        nextComponents[manifest.product] = {
          version: manifest.version,
          archiveDigest,
          wasmSha256: wasmSha,
          kind: 'function',
        };
      }

      updatedReceipt.release = activated.release;
      updatedReceipt.projection = activated.projection;
      updatedReceipt.bindings = digest(activated.bindings);
      updatedReceipt.components = nextComponents;
      const temp = receipt + '.' + randomUUID();
      await writeFile(temp, JSON.stringify(updatedReceipt) + '\n', { mode: 0o600 });
      await rename(temp, receipt);
      console.log(JSON.stringify(updatedReceipt));
    } finally {
      await rm(stageDir, { recursive: true, force: true });
    }
  } else if (installing) {
    const migrationMode = z
      .enum(['maintenance', 'online'])
      .default(release.migration?.mode === 'online' ? 'online' : 'maintenance')
      .parse(process.env.MDN_MIGRATION_MODE);
    const isOnlineUpgrade = command === 'upgrade' && migrationMode === 'online';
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
    if (!isOnlineUpgrade) {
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
    }
    if (command === 'upgrade') {
      await upgradePublicationStorage(db, { mode: migrationMode });
      if (isOnlineUpgrade) {
        // Verify owner isolation RLS and runtime role grants via pure read-only catalog queries (zero ACCESS EXCLUSIVE locks).
        const schemaName = db.schema.slice(1, -1);
        const rlsCheck = await db.query<{ relname: string; relrowsecurity: boolean; has_policy: boolean; has_access: boolean }>(
          `SELECT c.relname, c.relrowsecurity,
                  EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'eigos_owner_isolation') AS has_policy,
                  EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'eigos_owner_isolation_access') AS has_access
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = $1
              AND c.relname = ANY($2::text[])`,
          [schemaName, ['objects', 'links', 'actions', 'scenario_objects', 'scenario_links', 'data_connections', 'pipeline_definitions', 'candidate_bundles', 'solution_installations']],
        );
        const missingRls = rlsCheck.rows
          .filter((r) => !r.relrowsecurity || !r.has_policy || !r.has_access)
          .map((r) => r.relname);
        if (rlsCheck.rows.length < 9 || missingRls.length > 0) {
          throw new Conflict(
            `Online upgrade refused: owner isolation RLS requires maintenance-mode install (${missingRls.join(',') || 'missing_tables'})`,
          );
        }
        const privCheck = await db.query<{ ok: boolean }>(
          `SELECT has_schema_privilege($1, $2, 'USAGE')
              AND to_regclass($3) IS NOT NULL
              AND has_table_privilege($1, $4, 'SELECT,INSERT,UPDATE,DELETE') AS ok`,
          [runtimeRole, schemaName, `${db.schema}.account_provider_credentials`, `${db.schema}.objects`],
        );
        if (!privCheck.rows[0]?.ok) {
          throw new Conflict('Online upgrade refused: runtime role grants require maintenance-mode refresh');
        }
      }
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
    if (!active || active.digest !== model.digest || active.runtimeId !== db.runtimeId) {
      if (active && command !== 'upgrade') throw new Error('Use upgrade for an existing publication');
      active = await metadata.publish(model.document, installation.assemble(db), await Access.load(db, publisher));
    }
    await installation.afterActivation?.(db, active);
    if (!isOnlineUpgrade) {
      await installOwnerIsolation(db);
      await db.transaction((client) => grantVmRuntime(db, runtimeRole, client));
    }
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
      bindings: digest(active.bindings),
      runtime: db.runtimeId,
      migrationMode: command === 'upgrade' ? migrationMode : 'maintenance',
      ...(prior?.overlayDigest ? { overlayDigest: prior.overlayDigest } : {}),
      ...(prior?.overlayConfigDigest ? { overlayConfigDigest: prior.overlayConfigDigest } : {}),
      ...(prior?.components ? { components: prior.components } : {}),
    };
    // A role can only start after the complete installation has an atomic receipt.
    const temp = receipt + '.' + randomUUID();
    await writeFile(temp, JSON.stringify(result) + '\n', { mode: 0o600 });
    await rename(temp, receipt);
    console.log(JSON.stringify(result));
  } else {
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
