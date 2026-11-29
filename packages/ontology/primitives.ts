import { z } from 'zod';
import type { OntologyDocument } from './schema.js';

export type PropertyDefinition = OntologyDocument['objectTypes'][number]['properties'][string];
export type ObjectTypeDefinition = OntologyDocument['objectTypes'][number];
export type InterfaceTypeDefinition = OntologyDocument['interfaceTypes'][number];
export type LinkTypeDefinition = OntologyDocument['linkTypes'][number];
export type FunctionTypeDefinition = OntologyDocument['functionTypes'][number];
export type ActionTypeDefinition = OntologyDocument['actionTypes'][number];
export type DataSourceDefinition = OntologyDocument['dataSources'][number];
export type OntologySlice = Partial<Pick<
  OntologyDocument,
  | 'objectTypes'
  | 'interfaceTypes'
  | 'linkTypes'
  | 'functionTypes'
  | 'actionTypes'
  | 'dataSources'
  | 'sharedProperties'
  | 'valueTypes'
  | 'structTypes'
  | 'typeGroups'
>>;

export const jsonSchema = (schema: z.ZodType): Record<string, unknown> =>
  z.toJSONSchema(schema) as Record<string, unknown>;

/** Lowercase hex SHA-256 digest used for canonical IDs, proof digests, and content hashes. */
export const sha256Digest = z.string().regex(/^[a-f0-9]{64}$/);

/** ISO-8601 date-time string with explicit timezone offset. */
export const isoTimestamp = z.iso.datetime({ offset: true });

/** ISO-8601 calendar date (YYYY-MM-DD). */
export const isoDate = z.iso.date();

/** 24-hour wall-clock local time (HH:MM). Pattern matches network-contract.ts verbatim for schemaSubset proofs. */
export const localTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** ISO-4217 uppercase 3-letter currency code. */
export const currencyCode = z.string().regex(/^[A-Z]{3}$/);

/** Non-negative safe integer amount in minor currency units (e.g., fen / cents). */
export const cents = z.number().int().nonnegative().safe();

/** Strictly positive safe integer amount in minor currency units. */
export const positiveCents = z.number().int().positive().safe();

/** Decimal string representation of non-negative minor currency units (up to 18 digits). */
export const minorAmountString = z.string().regex(/^(0|[1-9]\d{0,17})$/);

export const nonNegativeInt = z.number().int().nonnegative().safe();
export const positiveInt = z.number().int().positive().safe();
export const shortText = z.string().min(1).max(500);
export const trimmedText = (max = 300) => z.string().trim().min(1).max(max);
export const httpsUrl = (max = 2000) => z.url({ protocol: /^https$/ }).max(max);

/**
 * Canonical provenance/evidence kinds shared across EIGOS observations, offers, and receipts.
 * Domains that genuinely only emit a subset should narrow via `evidenceOf([...])`.
 */
export const canonicalEvidenceValues = [
  'live',
  'live_readonly',
  'provider',
  'provider_sandbox',
  'provider_mock',
  'pa_reported',
  'synthetic',
] as const;
export type CanonicalEvidence = (typeof canonicalEvidenceValues)[number];
export const canonicalEvidence = z.enum(canonicalEvidenceValues);

export function evidenceOf<const T extends readonly [CanonicalEvidence, ...CanonicalEvidence[]]>(values: T) {
  return z.enum(values);
}

/** Standard read-only service observation evidence subset. */
export const serviceEvidence = evidenceOf(['live_readonly', 'pa_reported', 'provider_mock', 'synthetic']);

/** Canonical coordinate reference systems supported across providers. */
export const coordinateSystemSchema = z.enum(['wgs84', 'gcj02']);

/** Canonical geographic coordinates struct (`{ lat, lng }`, matching the `Coordinates` StructType). */
export const coordinatesSchema = z.strictObject({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

/** Canonical geographic point with explicit coordinate system (`GeoPoint` StructType). */
export const geoPointSchema = z.strictObject({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  coordinateSystem: coordinateSystemSchema,
});

/** Canonical monetary value struct (`{ amountMinor, currency }`, matching the `Money` StructType). */
export const moneySchema = z.strictObject({
  amountMinor: cents,
  currency: currencyCode,
});

export type PropertyOverride = Partial<Omit<PropertyDefinition, 'schema'>> & {
  schema?: Record<string, unknown>;
};

export interface DefinePropertiesOptions {
  descriptions?: Record<string, string>;
  overrides?: Record<string, PropertyOverride>;
}

/** Convert a Zod shape into Ontology property definitions with optional descriptions and metadata overrides. */
export function defineProperties(
  shape: Record<string, z.ZodType>,
  options?: DefinePropertiesOptions,
): Record<string, PropertyDefinition> {
  return Object.fromEntries(
    Object.entries(shape).map(([name, field]) => {
      const inner = field instanceof z.ZodOptional ? (field.unwrap() as z.ZodType) : field;
      const override = options?.overrides?.[name];
      const base: PropertyDefinition = {
        description: override?.description ?? options?.descriptions?.[name] ?? field.description ?? inner.description ?? name,
        required: override?.required ?? !field.isOptional(),
        schema: override?.schema ?? jsonSchema(inner),
      };
      return [name, override ? { ...override, ...base } : base];
    }),
  );
}

/** Return property names whose Zod schema is optional (suitable for `Interface.optionalProperties`). */
export function optionalPropertyNames(shape: Record<string, z.ZodType>): string[] {
  return Object.entries(shape)
    .filter(([, schema]) => schema.isOptional())
    .map(([name]) => name);
}

/** Build an identity mapping `{ [name]: name }` for Interface property/parameter/datasource bindings. */
export function identityMap(names: readonly string[]): Record<string, string> {
  return Object.fromEntries(names.map((name) => [name, name]));
}

type ObjectMetadata = Partial<Pick<
  ObjectTypeDefinition,
  'displayName' | 'primaryKey' | 'titleProperty' | 'bitemporal' | 'scope' | 'interfaces' | 'typeClasses' | 'classificationProperty' | 'classification' | 'groups' | 'status' | 'machinery' | 'renderHints'
>>;

export type DefineObjectSpec = ObjectMetadata & {
  apiName: string;
  description: string;
} & (
  | {
      shape: Record<string, z.ZodType>;
      descriptions?: Record<string, string>;
      propertyOverrides?: Record<string, PropertyOverride>;
      extraProperties?: Record<string, PropertyDefinition>;
    }
  | {
      schema: z.ZodObject<z.ZodRawShape>;
      descriptions?: Record<string, string>;
      propertyOverrides?: Record<string, PropertyOverride>;
      extraProperties?: Record<string, PropertyDefinition>;
    }
  | {
      properties: Record<string, PropertyDefinition>;
    }
);

/** Declaratively define an Ontology ObjectType with standard defaults (`id`/`name` keys, empty `interfaces`). */
export function defineObject(spec: DefineObjectSpec): ObjectTypeDefinition {
  const properties = 'properties' in spec
    ? spec.properties
    : {
        ...defineProperties(
          'schema' in spec ? (spec.schema.shape as Record<string, z.ZodType>) : spec.shape,
          { descriptions: spec.descriptions, overrides: spec.propertyOverrides },
        ),
        ...spec.extraProperties,
      };
  return {
    apiName: spec.apiName,
    displayName: spec.displayName ?? spec.apiName,
    description: spec.description,
    primaryKey: spec.primaryKey ?? 'id',
    titleProperty: spec.titleProperty ?? 'name',
    ...(spec.bitemporal !== undefined ? { bitemporal: spec.bitemporal } : {}),
    ...(spec.scope ? { scope: spec.scope } : {}),
    properties,
    interfaces: spec.interfaces ?? {},
    ...(spec.typeClasses ? { typeClasses: spec.typeClasses } : {}),
    ...(spec.classificationProperty ? { classificationProperty: spec.classificationProperty } : {}),
    ...(spec.classification ? { classification: spec.classification } : {}),
    ...(spec.groups ? { groups: spec.groups } : {}),
    ...(spec.status ? { status: spec.status } : {}),
    ...(spec.machinery ? { machinery: spec.machinery } : {}),
    ...(spec.renderHints ? { renderHints: spec.renderHints } : {}),
  };
}

export interface DefineLinkEnd {
  type: string;
  name: string;
  cardinality?: 'one' | 'many';
}

export interface DefineLinkSpec {
  apiName: string;
  description?: string;
  from: DefineLinkEnd;
  to: DefineLinkEnd;
  classification?: LinkTypeDefinition['classification'];
  properties?: LinkTypeDefinition['properties'];
  typeClasses?: LinkTypeDefinition['typeClasses'];
  status?: LinkTypeDefinition['status'];
  renderHints?: LinkTypeDefinition['renderHints'];
}

/**
 * Declaratively define an Ontology LinkType.
 * Defaults to N:1 (`from.cardinality = 'one'`, `to.cardinality = 'many'`); pass explicit cardinalities for 1:1 or M:N links.
 */
export function defineLink(spec: DefineLinkSpec): LinkTypeDefinition {
  return {
    apiName: spec.apiName,
    description: spec.description ?? spec.apiName,
    from: { type: spec.from.type, name: spec.from.name, cardinality: spec.from.cardinality ?? 'one' },
    to: { type: spec.to.type, name: spec.to.name, cardinality: spec.to.cardinality ?? 'many' },
    ...(spec.classification ? { classification: spec.classification } : {}),
    ...(spec.properties ? { properties: spec.properties } : {}),
    ...(spec.typeClasses ? { typeClasses: spec.typeClasses } : {}),
    ...(spec.status ? { status: spec.status } : {}),
    ...(spec.renderHints ? { renderHints: spec.renderHints } : {}),
  };
}

/** Convert a PascalCase Action API name to its conventional camelCase edit Function API name. */
export function toFunctionName(actionName: string): string {
  if (!actionName) return actionName;
  return actionName[0]!.toLowerCase() + actionName.slice(1);
}
