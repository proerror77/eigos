import { createHash } from 'node:crypto';
import { z } from 'zod';
import { digest } from '../core/identity.js';
import { readPrivateSourceFile } from '../core/private-source.js';
import type { Access } from '../runtime/access.js';
import type { Database } from '../runtime/database.js';
import type { Metadata } from '../runtime/metadata.js';

export const capabilityEvidenceTierSchema = z.enum([
  'provider_receipt',
  'pa_reported',
  'synthetic',
]);
export type CapabilityEvidenceTier = z.infer<typeof capabilityEvidenceTierSchema>;

export const capabilityScopeStateSchema = z.enum([
  'authorized',
  'pa_handoff_only',
  'requires_task_approval',
  'synthetic_rehearsal_only',
  'unconfigured',
  'expired',
  'not_supported',
]);
export type CapabilityScopeState = z.infer<typeof capabilityScopeStateSchema>;

export const listOperationalCapabilitiesSchema = z.strictObject({
  provider: z.string().min(1).max(80).optional(),
  capability: z.string().min(1).max(120).optional(),
  evidenceTier: capabilityEvidenceTierSchema.optional(),
});

export interface OperationalCapabilityEntry {
  capability: string;
  provider: string;
  environment: 'production' | 'sandbox' | 'synthetic' | 'unconfigured';
  evidenceTier: CapabilityEvidenceTier;
  authorizedScopes: {
    query: CapabilityScopeState;
    book: CapabilityScopeState;
    cancel: CapabilityScopeState;
    pay: CapabilityScopeState;
  };
  lastVerifiedAt: string | null;
  bindingVersion: string | null;
  bindingUpdatedAt: string | null;
  verificationInvalidatedByRebind: boolean;
  reconciliation: {
    mode: 'external_operations_readback' | 'pa_task_digest_verify' | 'readonly_source' | 'synthetic_rehearsal';
    timeoutPolicy: string;
    compensation: string;
  };
  ownership: {
    ownerTeam: string;
    alertChannel: string;
    guide: string;
  };
}

export interface CapabilityConnectionPaths {
  didi?: string;
  didiWatchSandbox?: string;
  didiPaReadsEnabled?: boolean;
  didiPaOrdersEnabled?: boolean;
  partnerRides?: string;
  amap?: string;
  amapRide?: string;
  fliggyHotel?: string;
  fliggyFlight?: string;
  tableCheck?: string;
  diningWeb?: string;
  diningMiniProgram?: string;
  localDelivery?: {
    TaobaoInstantDelivery?: string;
    Hema?: string;
  };
  serviceConnections?: string;
  stripeSandbox?: string;
  calendar?: string;
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

async function readJsonFileIfValid(filePath?: string): Promise<unknown | undefined> {
  if (!filePath) return undefined;
  try {
    return JSON.parse(await readPrivateSourceFile(filePath));
  } catch {
    return undefined;
  }
}

async function verifyKeyFileSha256(keyFile: string, expectedSha256: string, pattern?: RegExp): Promise<boolean> {
  try {
    const rawKey = (await readPrivateSourceFile(keyFile)).trim();
    if (!rawKey) return false;
    if (pattern && !pattern.test(rawKey)) return false;
    return sha256Hex(rawKey) === expectedSha256;
  } catch {
    return false;
  }
}

interface ValidatedOwnerBinding {
  state: 'active' | 'expired' | 'unconfigured';
  environment: 'production' | 'sandbox' | 'unconfigured';
  bindingVersion: string | null;
  readOnly?: boolean;
  ordersEnabled?: boolean;
  cancellationsEnabled?: boolean;
}

const unconfiguredBinding: ValidatedOwnerBinding = {
  state: 'unconfigured',
  environment: 'unconfigured',
  bindingVersion: null,
};

async function inspectPartnerRideBinding(
  filePath: string | undefined,
  owner: string,
  provider: 'Uber' | 'Grab',
): Promise<ValidatedOwnerBinding> {
  const parsed = await readJsonFileIfValid(filePath);
  if (!Array.isArray(parsed)) return unconfiguredBinding;
  const matches = parsed.filter(
    (item): item is Record<string, unknown> =>
      Boolean(item) && typeof item === 'object' && item.owner === owner && item.provider === provider,
  );
  if (matches.length !== 1) return unconfiguredBinding;
  const match = matches[0]!;
  const environment =
    match.environment === 'production' || match.environment === 'sandbox' ? match.environment : 'unconfigured';
  if (environment === 'unconfigured' || typeof match.bindingId !== 'string') return unconfiguredBinding;
  const expiresAt = typeof match.expiresAt === 'string' ? Date.parse(match.expiresAt) : NaN;
  const expired = !Number.isFinite(expiresAt) || expiresAt <= Date.now();
  const bindingVersion = `binding:${match.bindingId}`;
  if (expired) {
    return { state: 'expired', environment, bindingVersion };
  }
  if (match.active !== true) {
    return unconfiguredBinding;
  }
  return { state: 'active', environment, bindingVersion };
}

async function inspectDidiFileBinding(
  filePath: string | undefined,
  sandboxWatchPath: string | undefined,
  owner: string,
): Promise<ValidatedOwnerBinding> {
  const parsed = await readJsonFileIfValid(filePath);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return unconfiguredBinding;
  const rec = parsed as Record<string, unknown>;
  if (rec.owner !== owner) return unconfiguredBinding;
  const bindingObj =
    rec.binding && typeof rec.binding === 'object' && !Array.isArray(rec.binding)
      ? (rec.binding as Record<string, unknown>)
      : null;
  if (!bindingObj) return unconfiguredBinding;
  const environment: 'production' | 'sandbox' =
    bindingObj.environment === 'mock' || bindingObj.environment === 'sandbox' || Boolean(sandboxWatchPath)
      ? 'sandbox'
      : 'production';
  const bindingVersion = `didi-conn:${digest(rec).slice(0, 16)}`;
  if (typeof rec.expiresAt === 'string') {
    const exp = Date.parse(rec.expiresAt);
    if (!Number.isFinite(exp) || exp <= Date.now()) {
      return { state: 'expired', environment, bindingVersion };
    }
  }
  if (rec.active !== true) return unconfiguredBinding;
  const ordersEnabled = rec.ordersEnabled === true;
  const cancellationsEnabled = rec.cancellationsEnabled === true || (rec.cancellationsEnabled === undefined && ordersEnabled);
  return {
    state: 'active',
    environment,
    bindingVersion,
    ordersEnabled,
    cancellationsEnabled,
  };
}

const stripeTestKeyPattern = /^(?:sk|rk)_test_[A-Za-z0-9]+$/;
const stripeConnectionSchema = z.strictObject({
  owner: z.string().min(1),
  accountId: z.string().regex(/^acct_[A-Za-z0-9]+$/),
  merchant: z.string().trim().min(1).max(100),
  expiresAt: z.iso.datetime(),
  credentialFile: z.string().min(1),
  credentialSha256: z.string().regex(/^[a-f0-9]{64}$/),
});

async function inspectStripeSandboxBinding(
  filePath: string | undefined,
  owner: string,
): Promise<ValidatedOwnerBinding> {
  const parsed = stripeConnectionSchema.safeParse(await readJsonFileIfValid(filePath));
  if (!parsed.success || parsed.data.owner !== owner) {
    return unconfiguredBinding;
  }
  const conn = parsed.data;
  const bindingVersion = `stripe:${digest(conn).slice(0, 16)}`;
  if (Date.parse(conn.expiresAt) <= Date.now()) {
    return { state: 'expired', environment: 'sandbox', bindingVersion };
  }
  const keyValid = await verifyKeyFileSha256(conn.credentialFile, conn.credentialSha256, stripeTestKeyPattern);
  if (!keyValid) return unconfiguredBinding;
  return { state: 'active', environment: 'sandbox', bindingVersion };
}

async function inspectFliggyBinding(
  filePath: string | undefined,
  owner: string,
  kind: 'hotel' | 'flight',
): Promise<ValidatedOwnerBinding> {
  const parsed = await readJsonFileIfValid(filePath);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return unconfiguredBinding;
  const rec = parsed as Record<string, unknown>;
  if (rec.owner !== owner) return unconfiguredBinding;
  if (
    typeof rec.account !== 'string' ||
    typeof rec.appKey !== 'string' ||
    !/^\d+$/.test(rec.appKey) ||
    typeof rec.appSecret !== 'string' ||
    rec.appSecret.length < 8 ||
    typeof rec.expiresAt !== 'string'
  ) {
    return unconfiguredBinding;
  }
  const bindingVersion = `fliggy-${kind}:${digest({ owner: rec.owner, account: rec.account, appKey: rec.appKey, expiresAt: rec.expiresAt }).slice(0, 16)}`;
  const exp = Date.parse(rec.expiresAt);
  if (!Number.isFinite(exp) || exp <= Date.now()) {
    return { state: 'expired', environment: 'production', bindingVersion };
  }
  if (rec.enabled !== true) return unconfiguredBinding;
  const readOnly = kind === 'hotel' && rec.readOnly === true;
  return { state: 'active', environment: 'production', bindingVersion, readOnly };
}

async function inspectKeyedOwnerBinding(
  filePath: string | undefined,
  owner: string,
  prefix: string,
): Promise<ValidatedOwnerBinding> {
  const parsed = await readJsonFileIfValid(filePath);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return unconfiguredBinding;
  const rec = parsed as Record<string, unknown>;
  if (rec.owner !== owner) return unconfiguredBinding;
  if (typeof rec.expiresAt !== 'string' || typeof rec.keyFile !== 'string' || typeof rec.keySha256 !== 'string') {
    return unconfiguredBinding;
  }
  const bindingVersion = `${prefix}:${rec.keySha256.slice(0, 16)}`;
  const exp = Date.parse(rec.expiresAt);
  if (!Number.isFinite(exp) || exp <= Date.now()) {
    return { state: 'expired', environment: 'production', bindingVersion };
  }
  if (rec.active !== true) return unconfiguredBinding;
  const keyValid = await verifyKeyFileSha256(rec.keyFile, rec.keySha256);
  if (!keyValid) return unconfiguredBinding;
  return { state: 'active', environment: 'production', bindingVersion };
}

async function inspectMiniProgramBinding(
  filePath: string | undefined,
  owner: string,
): Promise<ValidatedOwnerBinding> {
  const parsed = await readJsonFileIfValid(filePath);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return unconfiguredBinding;
  const rec = parsed as Record<string, unknown>;
  if (rec.owner !== owner) return unconfiguredBinding;
  const mp =
    rec.miniProgram && typeof rec.miniProgram === 'object' && !Array.isArray(rec.miniProgram)
      ? (rec.miniProgram as Record<string, unknown>)
      : null;
  if (!mp || typeof mp.timeZone !== 'string') return unconfiguredBinding;
  try {
    new Intl.DateTimeFormat('en', { timeZone: mp.timeZone }).format();
  } catch {
    return unconfiguredBinding;
  }
  return {
    state: 'active',
    environment: 'production',
    bindingVersion: `miniprogram:${digest(rec).slice(0, 16)}`,
  };
}

async function inspectCalendarBinding(
  filePath: string | undefined,
  owner: string,
): Promise<ValidatedOwnerBinding> {
  const parsed = await readJsonFileIfValid(filePath);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return unconfiguredBinding;
  const rec = parsed as Record<string, unknown>;
  if (rec.owner !== owner) return unconfiguredBinding;
  if (
    !Array.isArray(rec.calendarIds) ||
    rec.calendarIds.length === 0 ||
    typeof rec.clientId !== 'string' ||
    typeof rec.clientSecret !== 'string' ||
    typeof rec.refreshToken !== 'string'
  ) {
    return unconfiguredBinding;
  }
  return {
    state: 'active',
    environment: 'production',
    bindingVersion: `calendar:${digest({ owner: rec.owner, calendarIds: rec.calendarIds, clientId: rec.clientId }).slice(0, 16)}`,
  };
}

interface ProviderVerificationMatcher {
  keyPrefix: string;
  resources: string[];
  objectTypes: string[];
}

async function queryLatestExternalOpVerification(
  db: Database,
  owner: string,
  matcher: ProviderVerificationMatcher,
  minTimestampIso: string | null,
): Promise<{ lastVerifiedAt: string | null; invalidatedByRebind: boolean }> {
  try {
    const { rows } = await db.query<{ updated_at: Date | string }>(
      `SELECT updated_at
         FROM ${db.schema}.external_operations
        WHERE owner = $1
          AND state = 'confirmed'
          AND (
            operation_key LIKE $2
            OR (
              jsonb_typeof(requirements) = 'array'
              AND EXISTS (
                SELECT 1
                  FROM jsonb_array_elements(requirements) AS req
                 WHERE req->>'resource' = ANY($3::text[])
                    OR req->'row'->>'type' = ANY($4::text[])
              )
            )
          )
        ORDER BY updated_at DESC
        LIMIT 1`,
      [owner, `${matcher.keyPrefix}%`, matcher.resources, matcher.objectTypes],
    );
    if (!rows.length || !rows[0]?.updated_at) {
      return { lastVerifiedAt: null, invalidatedByRebind: false };
    }
    const ts = new Date(rows[0].updated_at).toISOString();
    if (minTimestampIso && Date.parse(ts) < Date.parse(minTimestampIso)) {
      return { lastVerifiedAt: null, invalidatedByRebind: true };
    }
    return { lastVerifiedAt: ts, invalidatedByRebind: false };
  } catch {
    return { lastVerifiedAt: null, invalidatedByRebind: false };
  }
}

async function queryLatestPartnerRideVerification(
  db: Database,
  owner: string,
  capability: 'ride.uber.estimate' | 'ride.grab.estimate',
  expectedBindingId: string | null,
): Promise<string | null> {
  if (!expectedBindingId) return null;
  try {
    const { rows } = await db.query<{ answered_at: Date | string | null; request: Record<string, unknown> | null }>(
      `SELECT p.answered_at, p.request
         FROM ${db.schema}.pa_requests p
         JOIN ${db.schema}.tasks t ON t.id = p.task_id
        WHERE t.owner = $1
          AND p.capability = $2
          AND p.answered_at IS NOT NULL
        ORDER BY p.answered_at DESC
        LIMIT 1`,
      [owner, capability],
    );
    const latest = rows[0];
    if (!latest?.answered_at) return null;
    if (latest.request && typeof latest.request.bindingId === 'string' && latest.request.bindingId !== expectedBindingId) {
      return null;
    }
    return new Date(latest.answered_at).toISOString();
  } catch {
    return null;
  }
}

async function queryDidiAccountBinding(
  db: Database,
  owner: string,
): Promise<{ keySha256: string | null; updatedAt: string | null }> {
  try {
    const reg = (
      await db.query<{ reg: string | null }>(`SELECT to_regclass($1) AS reg`, [
        `${db.schema}.account_provider_credentials`,
      ])
    ).rows[0]?.reg;
    if (!reg) return { keySha256: null, updatedAt: null };
    const { rows } = await db.query<{ key_sha256: string; updated_at: Date | string }>(
      `SELECT key_sha256, updated_at
         FROM ${db.schema}.account_provider_credentials
        WHERE owner = $1 AND provider = 'didi'
        LIMIT 1`,
      [owner],
    );
    if (!rows.length || !rows[0]) return { keySha256: null, updatedAt: null };
    return {
      keySha256: rows[0].key_sha256,
      updatedAt: new Date(rows[0].updated_at).toISOString(),
    };
  } catch {
    return { keySha256: null, updatedAt: null };
  }
}

function scopeFromBinding(
  binding: ValidatedOwnerBinding,
  whenActive: CapabilityScopeState,
): CapabilityScopeState {
  if (binding.state === 'active') return whenActive;
  if (binding.state === 'expired') return 'expired';
  return 'unconfigured';
}

/**
 * Queries the real operational capability readiness matrix for the authenticated owner,
 * validating owner-scoped connector configurations, expiry windows, key hashes, account credential
 * versions, evidence tiers (`synthetic` | `pa_reported` | `provider_receipt`), granular operation
 * scopes, and post-rebind verification validity without introducing any parallel engine.
 */
export async function listOperationalCapabilities(
  db: Database,
  metadata: Metadata,
  connections: CapabilityConnectionPaths,
  access: Access,
  rawInput: unknown,
): Promise<{
  ontology: string;
  ontologyRelease: string;
  owner: string;
  generatedAt: string;
  capabilities: OperationalCapabilityEntry[];
}> {
  const input = listOperationalCapabilitiesSchema.parse(rawInput ?? {});
  const model = await metadata.active();
  const owner = access.principal.owner;
  access.requireReadScope(owner);
  access.require(model.document.id, 'view_definition', model.document.id);

  const [
    didiAccount,
    didiFile,
    uberBinding,
    grabBinding,
    amapRideBinding,
    fliggyHotelBinding,
    fliggyFlightBinding,
    tableCheckBinding,
    diningMiniProgramBinding,
    stripeSandboxBinding,
    calendarBinding,
  ] = await Promise.all([
    queryDidiAccountBinding(db, owner),
    inspectDidiFileBinding(connections.didi, connections.didiWatchSandbox, owner),
    inspectPartnerRideBinding(connections.partnerRides, owner, 'Uber'),
    inspectPartnerRideBinding(connections.partnerRides, owner, 'Grab'),
    inspectKeyedOwnerBinding(connections.amapRide, owner, 'amap-ride'),
    inspectFliggyBinding(connections.fliggyHotel, owner, 'hotel'),
    inspectFliggyBinding(connections.fliggyFlight, owner, 'flight'),
    inspectKeyedOwnerBinding(connections.tableCheck, owner, 'tablecheck'),
    inspectMiniProgramBinding(connections.diningMiniProgram, owner),
    inspectStripeSandboxBinding(connections.stripeSandbox, owner),
    inspectCalendarBinding(connections.calendar, owner),
  ]);

  const didiBindingVersion = didiAccount.keySha256
    ? `account-key:${didiAccount.keySha256.slice(0, 16)}`
    : didiFile.bindingVersion;
  const didiActive = Boolean(didiAccount.keySha256) || didiFile.state === 'active';
  const didiExpired = !didiAccount.keySha256 && didiFile.state === 'expired';

  const uberBindingId = uberBinding.bindingVersion?.startsWith('binding:')
    ? uberBinding.bindingVersion.slice('binding:'.length)
    : null;
  const grabBindingId = grabBinding.bindingVersion?.startsWith('binding:')
    ? grabBinding.bindingVersion.slice('binding:'.length)
    : null;

  const [
    didiVerification,
    uberLastVerifiedAt,
    grabLastVerifiedAt,
    fliggyHotelVerif,
    fliggyFlightVerif,
    tableCheckVerif,
    stripeVerif,
  ] = await Promise.all([
    queryLatestExternalOpVerification(
      db,
      owner,
      {
        keyPrefix: 'didi:',
        resources: [
          'Eigos/source/Didi',
          'Eigos/object/DidiRideOrder',
          'Eigos/object/ImmediateRide',
          'Eigos/object/PetRideOrder',
          'Eigos/object/ItineraryContinuityRideOrder',
        ],
        objectTypes: ['DidiRideOrder', 'ImmediateRide', 'PetRideOrder', 'ItineraryContinuityRideOrder'],
      },
      didiAccount.updatedAt,
    ),
    uberBinding.state === 'active'
      ? queryLatestPartnerRideVerification(db, owner, 'ride.uber.estimate', uberBindingId)
      : Promise.resolve(null),
    grabBinding.state === 'active'
      ? queryLatestPartnerRideVerification(db, owner, 'ride.grab.estimate', grabBindingId)
      : Promise.resolve(null),
    queryLatestExternalOpVerification(
      db,
      owner,
      {
        keyPrefix: 'fliggy-hotel:',
        resources: [
          'Eigos/source/FliggyHotelDistribution',
          'Eigos/source/FliggyHotels',
          'Eigos/object/FliggyHotelBooking',
          'Eigos/object/ItineraryContinuityHotelBooking',
        ],
        objectTypes: ['FliggyHotelBooking', 'ItineraryContinuityHotelBooking'],
      },
      null,
    ),
    queryLatestExternalOpVerification(
      db,
      owner,
      {
        keyPrefix: 'fliggy-flight:',
        resources: [
          'Eigos/source/FliggyFlights',
          'Eigos/object/FliggyFlightBooking',
          'Eigos/object/ItineraryContinuityFlightBooking',
        ],
        objectTypes: ['FliggyFlightBooking', 'ItineraryContinuityFlightBooking'],
      },
      null,
    ),
    queryLatestExternalOpVerification(
      db,
      owner,
      {
        keyPrefix: 'tablecheck:',
        resources: ['Eigos/source/TableCheck', 'Eigos/object/TableCheckReservation'],
        objectTypes: ['TableCheckReservation'],
      },
      null,
    ),
    queryLatestExternalOpVerification(
      db,
      owner,
      {
        keyPrefix: 'stripe:',
        resources: ['Eigos/object/StripeSandboxOrder', 'Eigos/object/StripePayment'],
        objectTypes: ['StripeSandboxOrder', 'StripePayment'],
      },
      null,
    ),
  ]);

  const didiCanBook = Boolean(didiAccount.keySha256) || Boolean(didiFile.ordersEnabled) || Boolean(connections.didiPaOrdersEnabled);
  const didiCanCancel =
    Boolean(didiAccount.keySha256) || Boolean(didiFile.cancellationsEnabled) || Boolean(connections.didiPaOrdersEnabled);

  const entries: OperationalCapabilityEntry[] = [
    {
      capability: 'ride.didi',
      provider: 'DiDi',
      environment: didiActive || didiExpired
        ? (didiFile.environment !== 'unconfigured'
            ? didiFile.environment
            : (connections.didiWatchSandbox ? 'sandbox' : 'production'))
        : 'unconfigured',
      evidenceTier: connections.didiPaReadsEnabled && didiFile.state !== 'active' ? 'pa_reported' : 'provider_receipt',
      authorizedScopes: {
        query: didiActive || connections.didiPaReadsEnabled ? 'authorized' : (didiExpired ? 'expired' : 'unconfigured'),
        book: (didiActive || connections.didiPaOrdersEnabled) && didiCanBook
          ? 'requires_task_approval'
          : (didiExpired ? 'expired' : 'unconfigured'),
        cancel: (didiActive || connections.didiPaOrdersEnabled) && didiCanCancel
          ? 'requires_task_approval'
          : (didiExpired ? 'expired' : 'unconfigured'),
        pay: 'pa_handoff_only',
      },
      lastVerifiedAt: didiActive ? didiVerification.lastVerifiedAt : null,
      bindingVersion: didiBindingVersion,
      bindingUpdatedAt: didiAccount.updatedAt,
      verificationInvalidatedByRebind: didiVerification.invalidatedByRebind,
      reconciliation: {
        mode: 'external_operations_readback',
        timeoutPolicy: 'Persist external_operations before dispatch; on lost response enter UnknownExternalOperation and query original order ID via DidiRideWatch',
        compensation: 'User/PA explicitly confirms cancellation on original order; never auto-resubmit',
      },
      ownership: {
        ownerTeam: 'mobility-connectors',
        alertChannel: 'ops-mobility',
        guide: 'docs/guides/service-planning.md',
      },
    },
    {
      capability: 'ride.uber.estimate',
      provider: 'Uber',
      environment: uberBinding.environment,
      evidenceTier: 'pa_reported',
      authorizedScopes: {
        query: scopeFromBinding(uberBinding, 'authorized'),
        book: 'pa_handoff_only',
        cancel: 'not_supported',
        pay: 'not_supported',
      },
      lastVerifiedAt: uberLastVerifiedAt,
      bindingVersion: uberBinding.bindingVersion,
      bindingUpdatedAt: null,
      verificationInvalidatedByRebind: false,
      reconciliation: {
        mode: 'pa_task_digest_verify',
        timeoutPolicy: 'Verify PA reply requestDigest, bindingId fingerprint, and <=5m observation freshness; orderCreated=false',
        compensation: 'Read-only quote & deep-link handoff; user confirms ride directly inside Uber App',
      },
      ownership: {
        ownerTeam: 'mobility-connectors',
        alertChannel: 'ops-mobility',
        guide: 'docs/guides/partner-rides.md',
      },
    },
    {
      capability: 'ride.grab.estimate',
      provider: 'Grab',
      environment: grabBinding.environment,
      evidenceTier: 'pa_reported',
      authorizedScopes: {
        query: scopeFromBinding(grabBinding, 'authorized'),
        book: 'pa_handoff_only',
        cancel: 'not_supported',
        pay: 'not_supported',
      },
      lastVerifiedAt: grabLastVerifiedAt,
      bindingVersion: grabBinding.bindingVersion,
      bindingUpdatedAt: null,
      verificationInvalidatedByRebind: false,
      reconciliation: {
        mode: 'pa_task_digest_verify',
        timeoutPolicy: 'Verify PA reply requestDigest, bindingId fingerprint, Grab appLink route parity, and <=5m freshness; orderCreated=false',
        compensation: 'Read-only Farefeed quote & deep-link handoff; user confirms ride directly inside Grab App',
      },
      ownership: {
        ownerTeam: 'mobility-connectors',
        alertChannel: 'ops-mobility',
        guide: 'docs/guides/partner-rides.md',
      },
    },
    {
      capability: 'ride.amap',
      provider: 'Amap',
      environment: amapRideBinding.environment,
      evidenceTier: 'provider_receipt',
      authorizedScopes: {
        query: scopeFromBinding(amapRideBinding, 'authorized'),
        book: scopeFromBinding(amapRideBinding, 'pa_handoff_only'),
        cancel: 'not_supported',
        pay: 'not_supported',
      },
      lastVerifiedAt: null,
      bindingVersion: amapRideBinding.bindingVersion,
      bindingUpdatedAt: null,
      verificationInvalidatedByRebind: false,
      reconciliation: {
        mode: 'readonly_source',
        timeoutPolicy: 'Read-only route/estimate source with strict coordinate CRS preservation',
        compensation: 'No remote order mutation',
      },
      ownership: {
        ownerTeam: 'mobility-connectors',
        alertChannel: 'ops-mobility',
        guide: 'docs/guides/service-planning.md',
      },
    },
    {
      capability: 'travel.fliggy.hotel',
      provider: 'Fliggy',
      environment: fliggyHotelBinding.environment,
      evidenceTier: 'provider_receipt',
      authorizedScopes: {
        query: scopeFromBinding(fliggyHotelBinding, 'authorized'),
        book: fliggyHotelBinding.readOnly ? 'not_supported' : scopeFromBinding(fliggyHotelBinding, 'requires_task_approval'),
        cancel: fliggyHotelBinding.readOnly ? 'not_supported' : scopeFromBinding(fliggyHotelBinding, 'requires_task_approval'),
        pay: fliggyHotelBinding.readOnly ? 'not_supported' : scopeFromBinding(fliggyHotelBinding, 'requires_task_approval'),
      },
      lastVerifiedAt: fliggyHotelBinding.state === 'active' ? fliggyHotelVerif.lastVerifiedAt : null,
      bindingVersion: fliggyHotelBinding.bindingVersion,
      bindingUpdatedAt: null,
      verificationInvalidatedByRebind: false,
      reconciliation: {
        mode: 'external_operations_readback',
        timeoutPolicy: 'Persist external_operations prior to TOP API call; reconcile via independent Fliggy hotel order query',
        compensation: 'Explicit user-approved Cancel/Close Action against verified supplier order state',
      },
      ownership: {
        ownerTeam: 'travel-commerce',
        alertChannel: 'ops-travel',
        guide: 'docs/guides/service-planning.md',
      },
    },
    {
      capability: 'travel.fliggy.flight',
      provider: 'Fliggy',
      environment: fliggyFlightBinding.environment,
      evidenceTier: 'provider_receipt',
      authorizedScopes: {
        query: scopeFromBinding(fliggyFlightBinding, 'authorized'),
        book: scopeFromBinding(fliggyFlightBinding, 'requires_task_approval'),
        cancel: scopeFromBinding(fliggyFlightBinding, 'requires_task_approval'),
        pay: scopeFromBinding(fliggyFlightBinding, 'requires_task_approval'),
      },
      lastVerifiedAt: fliggyFlightBinding.state === 'active' ? fliggyFlightVerif.lastVerifiedAt : null,
      bindingVersion: fliggyFlightBinding.bindingVersion,
      bindingUpdatedAt: null,
      verificationInvalidatedByRebind: false,
      reconciliation: {
        mode: 'external_operations_readback',
        timeoutPolicy: 'Persist external_operations prior to flight booking/pay; issuanceState populated only from verified ticket receipt',
        compensation: 'Explicit user-approved Cancel Action reconciled against supplier issuance status',
      },
      ownership: {
        ownerTeam: 'travel-commerce',
        alertChannel: 'ops-travel',
        guide: 'docs/guides/service-planning.md',
      },
    },
    {
      capability: 'dining.tablecheck',
      provider: 'TableCheck',
      environment: tableCheckBinding.environment,
      evidenceTier: 'provider_receipt',
      authorizedScopes: {
        query: scopeFromBinding(tableCheckBinding, 'authorized'),
        book: scopeFromBinding(tableCheckBinding, 'requires_task_approval'),
        cancel: scopeFromBinding(tableCheckBinding, 'requires_task_approval'),
        pay: 'not_supported',
      },
      lastVerifiedAt: tableCheckBinding.state === 'active' ? tableCheckVerif.lastVerifiedAt : null,
      bindingVersion: tableCheckBinding.bindingVersion,
      bindingUpdatedAt: null,
      verificationInvalidatedByRebind: false,
      reconciliation: {
        mode: 'external_operations_readback',
        timeoutPolicy: 'Idempotent external_operations reservation key with supplier booking readback',
        compensation: 'Explicit user-confirmed reservation cancellation Action',
      },
      ownership: {
        ownerTeam: 'dining-connectors',
        alertChannel: 'ops-dining',
        guide: 'docs/architecture/ontology.md',
      },
    },
    {
      capability: 'dining.miniprogram',
      provider: 'WeChatMiniProgram',
      environment: diningMiniProgramBinding.environment,
      evidenceTier: 'pa_reported',
      authorizedScopes: {
        query: scopeFromBinding(diningMiniProgramBinding, 'authorized'),
        book: scopeFromBinding(diningMiniProgramBinding, 'requires_task_approval'),
        cancel: scopeFromBinding(diningMiniProgramBinding, 'requires_task_approval'),
        pay: 'not_supported',
      },
      lastVerifiedAt: null,
      bindingVersion: diningMiniProgramBinding.bindingVersion,
      bindingUpdatedAt: null,
      verificationInvalidatedByRebind: false,
      reconciliation: {
        mode: 'pa_task_digest_verify',
        timeoutPolicy: 'PA-assisted mini-program session bound to original task & confirmation terms',
        compensation: 'Re-read reservation confirmation via PA before recording state transition',
      },
      ownership: {
        ownerTeam: 'dining-connectors',
        alertChannel: 'ops-dining',
        guide: 'docs/architecture/ontology.md',
      },
    },
    {
      capability: 'payment.alipay_agent_pay',
      provider: 'Alipay',
      environment: 'synthetic',
      evidenceTier: 'synthetic',
      authorizedScopes: {
        query: 'synthetic_rehearsal_only',
        book: 'pa_handoff_only',
        cancel: 'not_supported',
        pay: 'synthetic_rehearsal_only',
      },
      lastVerifiedAt: null,
      bindingVersion: 'rehearsal:sim-only',
      bindingUpdatedAt: null,
      verificationInvalidatedByRebind: false,
      reconciliation: {
        mode: 'synthetic_rehearsal',
        timeoutPolicy: 'Separate payment submission and settlement; on lost response read original order and independent Alipay receipt before marking paid',
        compensation: 'Default release restricts Taobao to product-link handoff; alipayAgentPayRehearsal accepts synthetic sim- orders only until production prepay_id + delegation contract is authorized',
      },
      ownership: {
        ownerTeam: 'payments-governance',
        alertChannel: 'ops-payments',
        guide: 'docs/guides/alipay-agent-pay.md',
      },
    },
    {
      capability: 'payment.stripe_sandbox',
      provider: 'Stripe',
      environment: stripeSandboxBinding.environment,
      evidenceTier: 'provider_receipt',
      authorizedScopes: {
        query: scopeFromBinding(stripeSandboxBinding, 'authorized'),
        book: 'not_supported',
        cancel: scopeFromBinding(stripeSandboxBinding, 'requires_task_approval'),
        pay: scopeFromBinding(stripeSandboxBinding, 'requires_task_approval'),
      },
      lastVerifiedAt: stripeSandboxBinding.state === 'active' ? stripeVerif.lastVerifiedAt : null,
      bindingVersion: stripeSandboxBinding.bindingVersion,
      bindingUpdatedAt: null,
      verificationInvalidatedByRebind: false,
      reconciliation: {
        mode: 'external_operations_readback',
        timeoutPolicy: 'Persist payment intent operation key prior to Stripe sandbox call; reconcile PaymentIntent status by original key',
        compensation: 'Sandbox writes still require explicit per-task user authorization per AGENTS.md',
      },
      ownership: {
        ownerTeam: 'payments-governance',
        alertChannel: 'ops-payments',
        guide: 'docs/guides/service-planning.md',
      },
    },
    {
      capability: 'calendar.journey_read',
      provider: 'ExternalCalendar',
      environment: calendarBinding.environment,
      evidenceTier: calendarBinding.state === 'active' ? 'provider_receipt' : 'pa_reported',
      authorizedScopes: {
        query: calendarBinding.state === 'active' ? 'authorized' : 'pa_handoff_only',
        book: 'not_supported',
        cancel: 'not_supported',
        pay: 'not_supported',
      },
      lastVerifiedAt: null,
      bindingVersion: calendarBinding.bindingVersion,
      bindingUpdatedAt: null,
      verificationInvalidatedByRebind: false,
      reconciliation: {
        mode: 'readonly_source',
        timeoutPolicy: 'Read-only busy/summary ingestion; external calendar writeback is not enabled without explicit connector & user approval',
        compensation: 'Proposed edits remain staged inside Ontology Scenario until reviewed merge',
      },
      ownership: {
        ownerTeam: 'scheduling-core',
        alertChannel: 'ops-scheduling',
        guide: 'docs/guides/scenarios-scheduling.md',
      },
    },
  ];

  const filtered = entries.filter((entry) => {
    if (input.provider && entry.provider.toLowerCase() !== input.provider.toLowerCase()) return false;
    if (input.capability && entry.capability !== input.capability) return false;
    if (input.evidenceTier && entry.evidenceTier !== input.evidenceTier) return false;
    return true;
  });

  return {
    ontology: model.document.id,
    ontologyRelease: model.release,
    owner,
    generatedAt: new Date().toISOString(),
    capabilities: filtered,
  };
}
