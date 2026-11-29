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
]);

const REQUIRED_INTERFACE_IMPLEMENTATIONS: ReadonlyArray<{ objectType: string; interfaceType: string }> = [
  { objectType: 'LuckinPickupOrder', interfaceType: 'FoodServiceOrder' },
  { objectType: 'McDonaldsDeliveryOrder', interfaceType: 'FoodServiceOrder' },
  { objectType: 'FliggyHotelBooking', interfaceType: 'TravelBooking' },
  { objectType: 'FliggyFlightBooking', interfaceType: 'TravelBooking' },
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

  return violations;
}

export function assertOntologyGovernance(document: OntologyDocument, model: Ontology): void {
  const violations = checkOntologyGovernance(document, model);
  if (violations.length) {
    const details = violations.map(v => `  - [${v.rule}] ${v.resource}: ${v.message}`).join('\n');
    throw new Error(`Ontology governance check failed with ${violations.length} violation(s):\n${details}`);
  }
}
