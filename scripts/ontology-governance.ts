import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Ontology } from '../packages/ontology/model.js';
import type { OntologyDocument } from '../packages/ontology/schema.js';
import {
  ACTION_EFFECT_BY_NAME,
  CONTRACT_PINNED_SCHEDULED_ACTIONS,
  EIGOS_PRIVACY_COMPARTMENTS,
  SENSITIVE_OBJECT_TYPES_REQUIRING_COMPARTMENTS,
} from '../packages/solutions/eigos/definition.js';

export interface GovernanceViolation {
  rule: string;
  resource: string;
  message: string;
}

export type ShadowSqlCategory =
  | 'auth_iam'
  | 'encrypted_secrets'
  | 'ops_runtime'
  | 'grandfathered_pending_p1_ontology';

export interface ShadowSqlAllowlistEntry {
  category: ShadowSqlCategory;
  file: string;
  reason: string;
}

/**
 * Explicit allowlist of app-level PostgreSQL tables declared outside Foundry-materialized
 * `packages/runtime/`. New business domain entities MUST be modeled in the Ontology
 * (`packages/ontology/` + `packages/solutions/eigos/definition.ts`) rather than adding
 * shadow SQL tables.
 */
export const APP_SQL_TABLE_ALLOWLIST: Readonly<Record<string, ShadowSqlAllowlistEntry>> = {
  account_provider_credentials: {
    category: 'encrypted_secrets',
    file: 'packages/capabilities/didi/account-credentials.ts',
    reason: 'AES-256-GCM sealed per-owner DiDi MCP credentials under strict private RLS',
  },
  peer_profiles: {
    category: 'grandfathered_pending_p1_ontology',
    file: 'packages/capabilities/peer-a2a/schema.ts',
    reason: 'Peer A2A discovery profile under participant-scoped FORCE RLS (pending P1 Ontology migration)',
  },
  peer_connections: {
    category: 'grandfathered_pending_p1_ontology',
    file: 'packages/capabilities/peer-a2a/schema.ts',
    reason: 'Peer A2A consent graph & invite digests under FORCE RLS (pending P1 Ontology migration)',
  },
  coordination_sessions: {
    category: 'grandfathered_pending_p1_ontology',
    file: 'packages/capabilities/peer-a2a/schema.ts',
    reason: 'Peer A2A dinner coordination sessions under FORCE RLS (pending P1 Ontology migration)',
  },
  coordination_participants: {
    category: 'grandfathered_pending_p1_ontology',
    file: 'packages/capabilities/peer-a2a/schema.ts',
    reason: 'Peer A2A participant & guest responses under FORCE RLS (pending P1 Ontology migration)',
  },
  vm_installation: {
    category: 'ops_runtime',
    file: 'apps/eigos-vm.ts',
    reason: 'Single-database VM installation receipt and crash-recovery journal',
  },
};

export const ALLOWED_ACTION_EFFECT_CLASSES = new Set<string>([
  'payment',
  'cancellation',
  'external_mutation',
  'external_read',
  'irreversible_commit',
  'internal_destructive',
  'internal_state',
]);

export interface DiscoveredSqlTable {
  file: string;
  table: string;
  line: number;
}

const DEFAULT_REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const SQL_SCAN_EXTENSIONS = new Set(['.ts', '.mts', '.js', '.mjs', '.sql']);
const CREATE_TABLE_PATTERN =
  /\bCREATE\s+(?:(?:UNLOGGED|TEMP(?:ORARY)?)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:\$\{[^}]+\}|"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?("?[A-Za-z_][A-Za-z0-9_]*"?)/gi;

function loadFoundryInventorySet(rootDir: string): Set<string> {
  const inventoryPath = join(rootDir, '.foundry-inventory.json');
  if (!existsSync(inventoryPath)) return new Set();
  try {
    const parsed = JSON.parse(readFileSync(inventoryPath, 'utf8')) as Record<string, unknown>;
    return new Set(Object.keys(parsed).map(key => key.replaceAll('\\', '/')));
  } catch {
    return new Set();
  }
}

function collectScannableFiles(dir: string, rootDir: string, foundryFiles: ReadonlySet<string>, out: string[]): void {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const rel = relative(rootDir, full).split(sep).join('/');
    if (entry.isDirectory()) {
      if (rel === 'packages/runtime' || rel.startsWith('packages/runtime/')) continue;
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'target') continue;
      collectScannableFiles(full, rootDir, foundryFiles, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (foundryFiles.has(rel)) continue;
    const dot = entry.name.lastIndexOf('.');
    const ext = dot >= 0 ? entry.name.slice(dot) : '';
    if (!SQL_SCAN_EXTENSIONS.has(ext)) continue;
    out.push(full);
  }
}

/**
 * Scans `packages/` (outside Foundry-materialized `packages/runtime/`) and `apps/`
 * (outside Foundry-materialized files) for `CREATE TABLE` DDL statements.
 */
export function scanShadowSqlTables(rootDir: string = DEFAULT_REPO_ROOT): DiscoveredSqlTable[] {
  const foundryFiles = loadFoundryInventorySet(rootDir);
  const files: string[] = [];
  for (const top of ['packages', 'apps']) {
    collectScannableFiles(join(rootDir, top), rootDir, foundryFiles, files);
  }
  const discovered: DiscoveredSqlTable[] = [];
  for (const file of files) {
    const rel = relative(rootDir, file).split(sep).join('/');
    const content = readFileSync(file, 'utf8');
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trimStart();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('--')) continue;
      CREATE_TABLE_PATTERN.lastIndex = 0;
      for (const match of line.matchAll(CREATE_TABLE_PATTERN)) {
        const rawTable = match[1];
        if (!rawTable) continue;
        const table = rawTable.replace(/^"|"$/g, '').toLowerCase();
        discovered.push({ file: rel, table, line: i + 1 });
      }
    }
  }
  return discovered;
}

export function checkShadowSqlTables(
  rootDir: string = DEFAULT_REPO_ROOT,
  allowlist: Readonly<Record<string, ShadowSqlAllowlistEntry>> = APP_SQL_TABLE_ALLOWLIST,
): GovernanceViolation[] {
  const violations: GovernanceViolation[] = [];
  const discovered = scanShadowSqlTables(rootDir);
  for (const item of discovered) {
    const entry = allowlist[item.table];
    if (!entry) {
      violations.push({
        rule: 'no-shadow-sql-tables',
        resource: `${item.file}:${item.line}`,
        message: `Unauthorized shadow SQL table '${item.table}' in ${item.file}:${item.line}. Model business domain entities in the Ontology instead, or add an explicit categorized entry to APP_SQL_TABLE_ALLOWLIST.`,
      });
      continue;
    }
    if (entry.file !== item.file) {
      violations.push({
        rule: 'shadow-sql-table-location',
        resource: `${item.file}:${item.line}`,
        message: `Allowlisted table '${item.table}' (${entry.category}) was declared in ${item.file}:${item.line} instead of ${entry.file}.`,
      });
    }
  }
  return violations;
}

const PROVIDER_BRAND_PREFIXES = [
  'Taobao',
  'Hema',
  'Didi',
  'Fliggy',
  'Amap',
  'Luma',
  'RollingGo',
  'Shopify',
  'TableCheck',
  'Luckin',
  'McDonalds',
  'Stripe',
  'Alipay',
  'Jd',
  'Meituan',
  'Dianping',
  'Resy',
];

const SINGULAR_S_SUFFIX = /(?:status|address|process|progress|series|access|class|business)$/i;
const UNCOUNTABLE_MANY_SUFFIX = /(?:availability|continuity|history|data|coverage|feedback|media|staff|metadata|evidence|info)$/i;
const BRITISH_CANCELLED = /(?:^|[_-])cancelled(?:$|[_-])/i;

export const HIDDEN_PROVENANCE_PROPERTIES = new Set<string>([
  'bindingId',
  'binding',
  'connectionRef',
  'sourceTaskId',
  'sourceAuthority',
  'authority',
  'authorityId',
  'deliveryAddressKey',
  'quoteRef',
  'operationRef',
  'inputDigest',
  'contentDigest',
  'proofDigest',
  'quoteDigest',
  'couponDigest',
  'approvalDigest',
  'profileDigest',
  'addressDigest',
  'lastComputeInvocationId',
  'lastModelArtifactDigest',
  'lastModelName',
  'lastModelVersion',
  'lastModelBindingId',
]);

const REQUIRED_INTERFACE_IMPLEMENTATIONS: ReadonlyArray<{ objectType: string; interfaceType: string }> = [
  { objectType: 'LuckinPickupOrder', interfaceType: 'FoodServiceOrder' },
  { objectType: 'McDonaldsDeliveryOrder', interfaceType: 'FoodServiceOrder' },
  { objectType: 'FliggyHotelBooking', interfaceType: 'TravelBooking' },
  { objectType: 'FliggyFlightBooking', interfaceType: 'TravelBooking' },
  { objectType: 'FliggyHotelBooking', interfaceType: 'NetHotelStay' },
  { objectType: 'DidiRideOrder', interfaceType: 'NetRideCommitment' },
];

function collectSchemaEnumValues(schema: unknown, path: string, out: Array<{ path: string; value: string }>) {
  if (!schema || typeof schema !== 'object') return;
  if (Array.isArray(schema)) {
    schema.forEach((item, index) => collectSchemaEnumValues(item, `${path}[${index}]`, out));
    return;
  }
  const record = schema as Record<string, unknown>;
  if (typeof record.const === 'string') out.push({ path, value: record.const });
  if (Array.isArray(record.enum)) {
    for (const value of record.enum) {
      if (typeof value === 'string') out.push({ path, value });
    }
  }
  for (const key of ['properties', 'patternProperties', '$defs', 'definitions']) {
    const child = record[key];
    if (child && typeof child === 'object' && !Array.isArray(child)) {
      for (const [name, sub] of Object.entries(child)) {
        collectSchemaEnumValues(sub, `${path}.${name}`, out);
      }
    }
  }
  for (const key of ['allOf', 'anyOf', 'oneOf', 'prefixItems', 'items', 'additionalProperties']) {
    if (record[key] !== undefined) collectSchemaEnumValues(record[key], `${path}.${key}`, out);
  }
}

export function checkOntologyGovernance(document: OntologyDocument, model: Ontology): GovernanceViolation[] {
  const violations: GovernanceViolation[] = [];
  const isProcessLog = (object: OntologyDocument['objectTypes'][number]) =>
    Boolean(object.typeClasses?.some(tag => tag.kind === 'machinery-log'));

  // 1. Every non-ProcessLog ObjectType must belong to a TypeGroup and have active status.
  for (const object of document.objectTypes) {
    if (isProcessLog(object)) {
      // 2. Every ProcessLog ObjectType must declare a Machinery state-transition model, SLA dwell targets, and conditional color metrics.
      if (!object.machinery || !object.machinery.states.length || !object.machinery.transitions.length) {
        violations.push({
          rule: 'machinery-required',
          resource: object.apiName,
          message: `ProcessLog ${object.apiName} must define machinery states and transitions`,
        });
      } else {
        const nonTerminalStates = object.machinery.states.filter(state => !state.terminal);
        if (nonTerminalStates.length > 0 && !nonTerminalStates.some(state => typeof state.dwellSeconds === 'number' && state.dwellSeconds > 0)) {
          violations.push({
            rule: 'machinery-dwell-required',
            resource: object.apiName,
            message: `ProcessLog ${object.apiName} must declare dwellSeconds on non-terminal states`,
          });
        }
        const nodeColors = object.machinery.metrics?.node?.colors;
        const edgeColors = object.machinery.metrics?.edge?.colors;
        if (!nodeColors || nodeColors.length < 2 || !edgeColors || edgeColors.length < 2) {
          violations.push({
            rule: 'machinery-color-metrics-required',
            resource: object.apiName,
            message: `ProcessLog ${object.apiName} must declare machinery.metrics.{node,edge}.colors thresholds`,
          });
        }
      }
      continue;
    }
    if (!object.groups?.length) {
      violations.push({
        rule: 'type-group-required',
        resource: object.apiName,
        message: `ObjectType ${object.apiName} is not assigned to any TypeGroup`,
      });
    }
    if (object.status !== 'active') {
      violations.push({
        rule: 'active-status-required',
        resource: object.apiName,
        message: `ObjectType ${object.apiName} must have status='active' (found ${String(object.status)})`,
      });
    }
  }

  // 3. No provider-branded Interface names.
  for (const iface of document.interfaceTypes) {
    const brand = PROVIDER_BRAND_PREFIXES.find(prefix =>
      iface.apiName.startsWith(prefix) &&
      (iface.apiName.length === prefix.length || /^[A-Z]/.test(iface.apiName[prefix.length]!)),
    );
    if (brand) {
      violations.push({
        rule: 'provider-neutral-interface',
        resource: iface.apiName,
        message: `Interface ${iface.apiName} must be provider-neutral (found provider prefix '${brand}')`,
      });
    }
  }

  // 4. Link role naming (camelCase) & cardinality-plurality sanity checks.
  for (const link of document.linkTypes) {
    for (const [side, end] of [['from', link.from], ['to', link.to]] as const) {
      if (!/^[a-z][A-Za-z0-9]*$/.test(end.name)) {
        violations.push({
          rule: 'link-role-camelcase',
          resource: `${link.apiName}.${side}`,
          message: `Link role ${end.type}.${end.name} must be camelCase`,
        });
      }
      if (end.cardinality === 'one' && /s$/i.test(end.name) && !SINGULAR_S_SUFFIX.test(end.name)) {
        violations.push({
          rule: 'link-cardinality-plurality',
          resource: `${link.apiName}.${side}`,
          message: `Link role ${end.type}.${end.name} has plural name with cardinality='one'`,
        });
      }
      if (end.cardinality === 'many' && !/s$/i.test(end.name) && !UNCOUNTABLE_MANY_SUFFIX.test(end.name)) {
        violations.push({
          rule: 'link-cardinality-plurality',
          resource: `${link.apiName}.${side}`,
          message: `Link role ${end.type}.${end.name} has singular name with cardinality='many'`,
        });
      }
    }
  }

  // 5. No British 'cancelled' spelling drift in ObjectType / Interface enums or Machinery states.
  for (const type of [...document.objectTypes, ...document.interfaceTypes]) {
    for (const [propName, property] of Object.entries(type.properties)) {
      const literals: Array<{ path: string; value: string }> = [];
      collectSchemaEnumValues(property.schema, `${type.apiName}.${propName}`, literals);
      for (const literal of literals) {
        if (BRITISH_CANCELLED.test(literal.value)) {
          violations.push({
            rule: 'us-canceled-spelling',
            resource: literal.path,
            message: `Use US spelling 'canceled' instead of '${literal.value}' at ${literal.path}`,
          });
        }
      }
    }
    if ('machinery' in type && type.machinery) {
      for (const state of type.machinery.states) {
        if (BRITISH_CANCELLED.test(state.name)) {
          violations.push({
            rule: 'us-canceled-spelling',
            resource: `${type.apiName}.machinery`,
            message: `Use US spelling 'canceled' instead of '${state.name}' in ${type.apiName}.machinery`,
          });
        }
      }
    }
  }

  // 6. Palantir semantic primitives hygiene.
  if (!document.sharedProperties?.length || !document.valueTypes?.length || !document.structTypes?.length) {
    violations.push({
      rule: 'semantic-primitives-required',
      resource: document.id,
      message: 'Ontology document must declare sharedProperties, valueTypes, and structTypes',
    });
  }
  for (const type of [...document.objectTypes, ...document.interfaceTypes]) {
    for (const [propName, property] of Object.entries(type.properties)) {
      const schema = property.schema;
      if (schema.type === 'string' && !Array.isArray(schema.anyOf) && !Array.isArray(schema.oneOf)) {
        if (propName === 'name' && property.sharedProperty !== 'BusinessName') {
          violations.push({
            rule: 'shared-property-wiring',
            resource: `${type.apiName}.name`,
            message: `${type.apiName}.name must reference SharedProperty 'BusinessName'`,
          });
        }
        if (schema.format === 'date-time' && property.valueType?.name !== 'Timestamp') {
          violations.push({
            rule: 'value-type-wiring',
            resource: `${type.apiName}.${propName}`,
            message: `${type.apiName}.${propName} (date-time) must reference ValueType 'Timestamp'`,
          });
        }
      }
      if (HIDDEN_PROVENANCE_PROPERTIES.has(propName)) {
        if (property.renderHints?.visibility !== 'hidden') {
          violations.push({
            rule: 'provenance-property-hidden',
            resource: `${type.apiName}.${propName}`,
            message: `Technical provenance property ${type.apiName}.${propName} must set renderHints.visibility='hidden'`,
          });
        }
        if (!property.classification || property.classification.sensitivity === 'PUBLIC') {
          violations.push({
            rule: 'provenance-property-classified',
            resource: `${type.apiName}.${propName}`,
            message: `Technical provenance property ${type.apiName}.${propName} must declare non-public classification`,
          });
        }
      }
    }
  }

  // 6b. Every FunctionType must declare explicit dependencies (and never leak GeometryAsset onto unrelated functions).
  const geometryFunctions = new Set(['registerGeometry', 'annotateGeometry']);
  for (const fn of document.functionTypes) {
    if (!fn.dependencies) {
      violations.push({
        rule: 'function-dependencies-required',
        resource: fn.apiName,
        message: `FunctionType ${fn.apiName} must declare explicit dependencies`,
      });
    } else if (!geometryFunctions.has(fn.apiName) && fn.dependencies.objectTypes?.includes('GeometryAsset')) {
      violations.push({
        rule: 'function-dependencies-geometry-clobber',
        resource: fn.apiName,
        message: `FunctionType ${fn.apiName} must not inherit GeometryAsset fallback dependencies`,
      });
    }
  }

  // 7. Required provider-neutral order and booking Interface implementations.
  for (const { objectType, interfaceType } of REQUIRED_INTERFACE_IMPLEMENTATIONS) {
    if (!model.objects.has(objectType) || !model.interfaces.has(interfaceType) || !model.implements(objectType, interfaceType)) {
      violations.push({
        rule: 'required-interface-implementation',
        resource: `${objectType}->${interfaceType}`,
        message: `ObjectType ${objectType} must implement provider-neutral Interface ${interfaceType}`,
      });
    }
  }

  // 8. Palantir TypeClasses hygiene across semantic primitives, Objects, Properties, Interfaces, Actions, and Functions.
  for (const sp of document.sharedProperties ?? []) {
    if (!sp.typeClasses?.length) {
      violations.push({
        rule: 'type-classes-required',
        resource: `SharedProperty:${sp.apiName}`,
        message: `SharedProperty ${sp.apiName} must declare semantic typeClasses`,
      });
    }
  }
  for (const vt of document.valueTypes ?? []) {
    if (!vt.typeClasses?.length) {
      violations.push({
        rule: 'type-classes-required',
        resource: `ValueType:${vt.apiName}@${vt.version}`,
        message: `ValueType ${vt.apiName}@${vt.version} must declare semantic typeClasses`,
      });
    }
  }
  for (const st of document.structTypes ?? []) {
    if (!st.typeClasses?.length) {
      violations.push({
        rule: 'type-classes-required',
        resource: `StructType:${st.apiName}`,
        message: `StructType ${st.apiName} must declare semantic typeClasses`,
      });
    }
  }
  for (const object of document.objectTypes) {
    const resolvedObj = model.object(object.apiName);
    if (!object.typeClasses?.length) {
      violations.push({
        rule: 'type-classes-required',
        resource: `ObjectType:${object.apiName}`,
        message: `ObjectType ${object.apiName} must declare typeClasses`,
      });
    }
    const pkProp = resolvedObj.properties[object.primaryKey];
    if (!pkProp?.typeClasses?.some(tag => tag.kind === 'identity' && tag.name === 'primary_key')) {
      violations.push({
        rule: 'primary-key-type-class',
        resource: `${object.apiName}.${object.primaryKey}`,
        message: `${object.apiName}.${object.primaryKey} must carry typeClass identity:primary_key`,
      });
    }
    const titleProp = resolvedObj.properties[object.titleProperty];
    if (!titleProp?.typeClasses?.some(tag => tag.kind === 'hubble' && tag.name === 'title')) {
      violations.push({
        rule: 'title-property-type-class',
        resource: `${object.apiName}.${object.titleProperty}`,
        message: `${object.apiName}.${object.titleProperty} must carry typeClass hubble:title`,
      });
    }
  }
  for (const iface of document.interfaceTypes) {
    if (!iface.typeClasses?.length) {
      violations.push({
        rule: 'type-classes-required',
        resource: `InterfaceType:${iface.apiName}`,
        message: `InterfaceType ${iface.apiName} must declare typeClasses`,
      });
    }
  }

  // 9. Cross-process Machinery execution gates & Scenario evaluation metrics presence.
  const crossProcessGatedLogs = document.objectTypes.filter(obj =>
    obj.machinery?.transitions.some(t => Boolean(t.execution?.requires?.length)),
  );
  if (crossProcessGatedLogs.length < 5) {
    violations.push({
      rule: 'machinery-cross-process-gates-required',
      resource: document.id,
      message: `Ontology must declare cross-process execution.requires gates on at least 5 ProcessLogs (found ${crossProcessGatedLogs.length})`,
    });
  }
  const scenarioMetricFns = document.functionTypes.filter(fn =>
    fn.typeClasses?.some(tag => tag.kind === 'evaluation' && tag.name === 'scenario_metric'),
  );
  if (scenarioMetricFns.length < 2) {
    violations.push({
      rule: 'scenario-evaluation-metrics-required',
      resource: document.id,
      message: `Ontology must publish at least 2 quantitative Scenario evaluation metric Functions (found ${scenarioMetricFns.length})`,
    });
  }

  // 10. Every ActionType must declare an explicit `effect:*` TypeClass (or be a contract-pinned scheduled Action mapped in ACTION_EFFECT_BY_NAME) for accurate MCP safety hints.
  for (const action of document.actionTypes) {
    const effectTags = (action.typeClasses ?? []).filter(tag => tag.kind === 'effect');
    if (effectTags.length === 0) {
      const pinnedEffect = CONTRACT_PINNED_SCHEDULED_ACTIONS.has(action.apiName)
        ? ACTION_EFFECT_BY_NAME.get(action.apiName)
        : undefined;
      if (!pinnedEffect || !ALLOWED_ACTION_EFFECT_CLASSES.has(pinnedEffect)) {
        violations.push({
          rule: 'action-effect-type-class-required',
          resource: `ActionType:${action.apiName}`,
          message: `ActionType ${action.apiName} must declare an explicit effect:* TypeClass`,
        });
      }
    } else {
      for (const tag of effectTags) {
        if (!ALLOWED_ACTION_EFFECT_CLASSES.has(tag.name)) {
          violations.push({
            rule: 'action-effect-type-class-valid',
            resource: `ActionType:${action.apiName}`,
            message: `ActionType ${action.apiName} has unrecognized effect TypeClass '${tag.name}'`,
          });
        }
      }
    }
  }

  // 11. Zero exact trigger term collisions across published AgentProfiles.
  const seenTerms = new Map<string, string>();
  for (const profile of document.agentProfiles ?? []) {
    for (const rawTerm of profile.terms) {
      const normalized = rawTerm.trim().toLowerCase();
      if (!normalized) continue;
      const existing = seenTerms.get(normalized);
      if (existing && existing !== profile.apiName) {
        violations.push({
          rule: 'agent-profile-trigger-collision',
          resource: `${existing}<->${profile.apiName}`,
          message: `Overlapping AgentProfile trigger term '${rawTerm}' between ${existing} and ${profile.apiName}`,
        });
      } else {
        seenTerms.set(normalized, profile.apiName);
      }
    }
  }

  // 12. Shadow-SQL drift guard outside Foundry-materialized `packages/runtime/`.
  violations.push(...checkShadowSqlTables());

  // 13. Zero orphan (0-implementer) Interfaces across the published Ontology (including imported EigosNetwork v2).
  for (const [ifaceName] of model.interfaces) {
    if (model.concreteTypes(ifaceName).length === 0) {
      violations.push({
        rule: 'no-orphan-interfaces',
        resource: `InterfaceType:${ifaceName}`,
        message: `Interface ${ifaceName} has 0 concrete implementing ObjectTypes`,
      });
    }
  }

  // 14. Palantir privacy data compartments: all 4 canonical privacy domains active and every sensitive ObjectType covered.
  const allowedCompartments = new Set<string>(Object.values(EIGOS_PRIVACY_COMPARTMENTS));
  const usedCompartments = new Set<string>();
  const objectCompartments = new Map<string, Set<string>>();
  for (const object of document.objectTypes) {
    for (const [propName, property] of Object.entries(object.properties)) {
      const compartments = property.classification?.compartments ?? [];
      for (const tag of compartments) {
        if (!allowedCompartments.has(tag)) {
          violations.push({
            rule: 'privacy-compartment-recognized',
            resource: `${object.apiName}.${propName}`,
            message: `Unrecognized privacy compartment '${tag}' on ${object.apiName}.${propName}`,
          });
        }
        usedCompartments.add(tag);
        let bucket = objectCompartments.get(object.apiName);
        if (!bucket) {
          bucket = new Set();
          objectCompartments.set(object.apiName, bucket);
        }
        bucket.add(tag);
      }
    }
  }
  for (const requiredDomain of allowedCompartments) {
    if (!usedCompartments.has(requiredDomain)) {
      violations.push({
        rule: 'privacy-compartment-domain-active',
        resource: `${document.id}:${requiredDomain}`,
        message: `Canonical privacy compartment '${requiredDomain}' has no classified properties in ${document.id}`,
      });
    }
  }
  for (const sensitiveType of SENSITIVE_OBJECT_TYPES_REQUIRING_COMPARTMENTS) {
    if (!objectCompartments.get(sensitiveType)?.size) {
      violations.push({
        rule: 'sensitive-object-compartment-required',
        resource: `ObjectType:${sensitiveType}`,
        message: `Sensitive ObjectType ${sensitiveType} must classify at least one property with a privacy compartment`,
      });
    }
  }

  return violations;
}

export function assertOntologyGovernance(document: OntologyDocument, model: Ontology): void {
  const violations = checkOntologyGovernance(document, model);
  if (violations.length) {
    const details = violations.map(v => `  - [${v.rule}] ${v.resource}: ${v.message}`).join('\n');
    throw new Error(`Ontology governance check failed with ${violations.length} violation(s):\n${details}`);
  }
}
