import { createHash } from 'node:crypto';
import { z } from 'zod';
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

async function hashConnectionFile(filePath?: string): Promise<{ digest: string | null; raw: string | null }> {
  if (!filePath) return { digest: null, raw: null };
  try {
    const raw = await readPrivateSourceFile(filePath);
    return { digest: `file-sha256:${sha256Hex(raw).slice(0, 16)}`, raw };
  } catch {
    return { digest: null, raw: null };
  }
}

interface PartnerRideBindingInfo {
  environment: 'production' | 'sandbox' | 'unconfigured';
  bindingVersion: string | null;
  active: boolean;
  expired: boolean;
}

async function inspectPartnerRideBinding(
  filePath: string | undefined,
  owner: string,
  provider: 'Uber' | 'Grab',
): Promise<PartnerRideBindingInfo> {
  const { raw } = await hashConnectionFile(filePath);
  if (!raw) {
    return { environment: 'unconfigured', bindingVersion: null, active: false, expired: false };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return { environment: 'unconfigured', bindingVersion: null, active: false, expired: false };
    }
    const matches = parsed.filter(
      (item: Record<string, unknown>) => item && item.owner === owner && item.provider === provider,
    );
    if (matches.length !== 1) {
      return { environment: 'unconfigured', bindingVersion: null, active: false, expired: false };
    }
    const match = matches[0] as Record<string, unknown>;
    const expiresAt = typeof match.expiresAt === 'string' ? Date.parse(match.expiresAt) : NaN;
    const expired = Number.isFinite(expiresAt) ? expiresAt <= Date.now() : true;
    const active = match.active === true && !expired;
    const environment = match.environment === 'production' || match.environment === 'sandbox'
      ? match.environment
      : 'unconfigured';
    const bindingId = typeof match.bindingId === 'string' ? match.bindingId : null;
    return {
      environment,
      bindingVersion: bindingId ? `binding:${bindingId}` : null,
      active,
      expired,
    };
  } catch {
    return { environment: 'unconfigured', bindingVersion: null, active: false, expired: false };
  }
}

async function queryLatestExternalOpVerification(
  db: Database,
  owner: string,
  keyPrefix: string,
  minTimestampIso: string | null,
): Promise<{ lastVerifiedAt: string | null; invalidatedByRebind: boolean }> {
  try {
    const { rows } = await db.query<{ updated_at: Date | string }>(
      `SELECT updated_at
         FROM ${db.schema}.external_operations
        WHERE owner = $1
          AND operation_key LIKE $2
          AND state = 'confirmed'
        ORDER BY updated_at DESC
        LIMIT 1`,
      [owner, `${keyPrefix}%`],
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

/**
 * Queries the real operational capability readiness matrix for the authenticated owner,
 * binding connector configurations, account credential versions, evidence tiers
 * (`synthetic` | `pa_reported` | `provider_receipt`), granular operation scopes,
 * and post-rebind verification validity without introducing any parallel engine.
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
    amapRideFile,
    fliggyHotelFile,
    fliggyFlightFile,
    tableCheckFile,
    diningMiniProgramFile,
    stripeSandboxFile,
    calendarFile,
  ] = await Promise.all([
    queryDidiAccountBinding(db, owner),
    hashConnectionFile(connections.didi),
    inspectPartnerRideBinding(connections.partnerRides, owner, 'Uber'),
    inspectPartnerRideBinding(connections.partnerRides, owner, 'Grab'),
    hashConnectionFile(connections.amapRide),
    hashConnectionFile(connections.fliggyHotel),
    hashConnectionFile(connections.fliggyFlight),
    hashConnectionFile(connections.tableCheck),
    hashConnectionFile(connections.diningMiniProgram),
    hashConnectionFile(connections.stripeSandbox),
    hashConnectionFile(connections.calendar),
  ]);

  const didiBindingVersion = didiAccount.keySha256
    ? `account-key:${didiAccount.keySha256.slice(0, 16)}`
    : didiFile.digest;
  const didiConfigured = Boolean(didiBindingVersion);
  const [didiVerification, fliggyHotelVerif, fliggyFlightVerif, tableCheckVerif, stripeVerif] =
    await Promise.all([
      queryLatestExternalOpVerification(db, owner, 'didi:', didiAccount.updatedAt),
      queryLatestExternalOpVerification(db, owner, 'fliggy-hotel:', null),
      queryLatestExternalOpVerification(db, owner, 'fliggy-flight:', null),
      queryLatestExternalOpVerification(db, owner, 'tablecheck:', null),
      queryLatestExternalOpVerification(db, owner, 'stripe:', null),
    ]);

  const entries: OperationalCapabilityEntry[] = [
    {
      capability: 'ride.didi',
      provider: 'DiDi',
      environment: didiConfigured
        ? (connections.didiWatchSandbox ? 'sandbox' : 'production')
        : 'unconfigured',
      evidenceTier: connections.didiPaReadsEnabled && !didiFile.digest ? 'pa_reported' : 'provider_receipt',
      authorizedScopes: {
        query: didiConfigured || connections.didiPaReadsEnabled ? 'authorized' : 'unconfigured',
        book: didiConfigured || connections.didiPaOrdersEnabled ? 'requires_task_approval' : 'unconfigured',
        cancel: didiConfigured || connections.didiPaOrdersEnabled ? 'requires_task_approval' : 'unconfigured',
        pay: 'pa_handoff_only',
      },
      lastVerifiedAt: didiConfigured ? didiVerification.lastVerifiedAt : null,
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
        query: uberBinding.active ? 'authorized' : (uberBinding.expired ? 'expired' : 'unconfigured'),
        book: 'pa_handoff_only',
        cancel: 'not_supported',
        pay: 'not_supported',
      },
      lastVerifiedAt: null,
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
        query: grabBinding.active ? 'authorized' : (grabBinding.expired ? 'expired' : 'unconfigured'),
        book: 'pa_handoff_only',
        cancel: 'not_supported',
        pay: 'not_supported',
      },
      lastVerifiedAt: null,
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
      environment: amapRideFile.digest ? 'production' : 'unconfigured',
      evidenceTier: 'provider_receipt',
      authorizedScopes: {
        query: amapRideFile.digest ? 'authorized' : 'unconfigured',
        book: amapRideFile.digest ? 'pa_handoff_only' : 'unconfigured',
        cancel: 'not_supported',
        pay: 'not_supported',
      },
      lastVerifiedAt: null,
      bindingVersion: amapRideFile.digest,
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
      environment: fliggyHotelFile.digest ? 'production' : 'unconfigured',
      evidenceTier: 'provider_receipt',
      authorizedScopes: {
        query: fliggyHotelFile.digest ? 'authorized' : 'unconfigured',
        book: fliggyHotelFile.digest ? 'requires_task_approval' : 'unconfigured',
        cancel: fliggyHotelFile.digest ? 'requires_task_approval' : 'unconfigured',
        pay: fliggyHotelFile.digest ? 'requires_task_approval' : 'unconfigured',
      },
      lastVerifiedAt: fliggyHotelFile.digest ? fliggyHotelVerif.lastVerifiedAt : null,
      bindingVersion: fliggyHotelFile.digest,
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
      environment: fliggyFlightFile.digest ? 'production' : 'unconfigured',
      evidenceTier: 'provider_receipt',
      authorizedScopes: {
        query: fliggyFlightFile.digest ? 'authorized' : 'unconfigured',
        book: fliggyFlightFile.digest ? 'requires_task_approval' : 'unconfigured',
        cancel: fliggyFlightFile.digest ? 'requires_task_approval' : 'unconfigured',
        pay: fliggyFlightFile.digest ? 'requires_task_approval' : 'unconfigured',
      },
      lastVerifiedAt: fliggyFlightFile.digest ? fliggyFlightVerif.lastVerifiedAt : null,
      bindingVersion: fliggyFlightFile.digest,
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
      environment: tableCheckFile.digest ? 'production' : 'unconfigured',
      evidenceTier: 'provider_receipt',
      authorizedScopes: {
        query: tableCheckFile.digest ? 'authorized' : 'unconfigured',
        book: tableCheckFile.digest ? 'requires_task_approval' : 'unconfigured',
        cancel: tableCheckFile.digest ? 'requires_task_approval' : 'unconfigured',
        pay: 'not_supported',
      },
      lastVerifiedAt: tableCheckFile.digest ? tableCheckVerif.lastVerifiedAt : null,
      bindingVersion: tableCheckFile.digest,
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
      environment: diningMiniProgramFile.digest ? 'production' : 'unconfigured',
      evidenceTier: 'pa_reported',
      authorizedScopes: {
        query: diningMiniProgramFile.digest ? 'authorized' : 'unconfigured',
        book: diningMiniProgramFile.digest ? 'requires_task_approval' : 'unconfigured',
        cancel: diningMiniProgramFile.digest ? 'requires_task_approval' : 'unconfigured',
        pay: 'not_supported',
      },
      lastVerifiedAt: null,
      bindingVersion: diningMiniProgramFile.digest,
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
      environment: stripeSandboxFile.digest ? 'sandbox' : 'unconfigured',
      evidenceTier: 'provider_receipt',
      authorizedScopes: {
        query: stripeSandboxFile.digest ? 'authorized' : 'unconfigured',
        book: 'not_supported',
        cancel: stripeSandboxFile.digest ? 'requires_task_approval' : 'unconfigured',
        pay: stripeSandboxFile.digest ? 'requires_task_approval' : 'unconfigured',
      },
      lastVerifiedAt: stripeSandboxFile.digest ? stripeVerif.lastVerifiedAt : null,
      bindingVersion: stripeSandboxFile.digest,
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
      environment: calendarFile.digest ? 'production' : 'unconfigured',
      evidenceTier: calendarFile.digest ? 'provider_receipt' : 'pa_reported',
      authorizedScopes: {
        query: calendarFile.digest ? 'authorized' : 'pa_handoff_only',
        book: 'not_supported',
        cancel: 'not_supported',
        pay: 'not_supported',
      },
      lastVerifiedAt: null,
      bindingVersion: calendarFile.digest,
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

  const filtered = entries.filter(entry => {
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
