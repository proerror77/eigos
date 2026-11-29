import type { Ontology } from '../packages/ontology/model.js';
import type { OntologyDocument } from '../packages/ontology/schema.js';

export interface GovernanceViolation {
  rule: string;
  resource: string;
  message: string;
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
  'Stripe',
  'Alipay',
  'Jd',
  'Meituan',
  'Dianping',
  'Resy',
];

// Temporary standalone-branch allowlists removed during final integration once domain branches merge.
const PENDING_DOMAIN_MIGRATION_INTERFACES = new Set<string>([
  'TaobaoInstantDeliveryCartEditing',
  'TaobaoInstantDeliveryOrdering',
  'HemaCartEditing',
  'HemaOrdering',
]);
const PENDING_SPELLING_MIGRATION_TYPES = new Set<string>([
  'FlightWatch',
  'FlightWatchStateLog',
  'ItineraryContinuity',
  'FliggyHotelBooking',
  'FliggyHotelBookingStateLog',
]);

const SINGULAR_S_SUFFIX = /(?:status|address|process|progress|series|access|class|business)$/i;
const UNCOUNTABLE_MANY_SUFFIX = /(?:availability|continuity|history|data|coverage|feedback|media|staff|metadata|evidence|info)$/i;
const BRITISH_CANCELLED = /(?:^|[_-])cancelled(?:$|[_-])/i;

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

export function checkOntologyGovernance(document: OntologyDocument, _model: Ontology): GovernanceViolation[] {
  const violations: GovernanceViolation[] = [];
  const isProcessLog = (object: OntologyDocument['objectTypes'][number]) =>
    Boolean(object.typeClasses?.some(tag => tag.kind === 'machinery-log'));

  // 1. Every non-ProcessLog ObjectType must belong to a TypeGroup and have active status.
  for (const object of document.objectTypes) {
    if (isProcessLog(object)) {
      // 2. Every ProcessLog ObjectType must declare a Machinery state-transition model.
      if (!object.machinery || !object.machinery.states.length || !object.machinery.transitions.length) {
        violations.push({
          rule: 'machinery-required',
          resource: object.apiName,
          message: `ProcessLog ${object.apiName} must define machinery states and transitions`,
        });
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
    if (PENDING_DOMAIN_MIGRATION_INTERFACES.has(iface.apiName)) continue;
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
    if (PENDING_SPELLING_MIGRATION_TYPES.has(type.apiName)) continue;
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
