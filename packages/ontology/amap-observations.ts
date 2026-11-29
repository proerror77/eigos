import { z } from 'zod';
import { geopointJsonSchema, geoshapeJsonSchema } from './geospatial.js';
import { adcode, mapAddress } from './maps.js';
import {
  coordinatesSchema, defineLink, defineObject, defineProperties, evidenceOf, geoPointSchema, identityMap,
  isoTimestamp, jsonSchema as json, nonNegativeInt, positiveInt, serviceEvidence, sha256Digest,
  trimmedText,
} from './primitives.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';

const label = trimmedText(250);
const metric = nonNegativeInt;
export const amapCityCode = z.string().regex(/^\d{3,4}$/);
export const amapGcjPoint = geoPointSchema.extend({ coordinateSystem: z.literal('gcj02') });
const areaCodes = { cityCode: amapCityCode.optional(), adcode: adcode.optional() };
const endpoint = z.union([
  z.strictObject({
    point: amapGcjPoint, name: label.optional(), city: label.optional(), address: label.optional(), ...areaCodes,
  }),
  z.strictObject({ place: objectRefSchema, ...areaCodes }),
]);
export const amapRouteInput = z.strictObject({
  origin: endpoint, destination: endpoint, mode: z.enum(['walking', 'driving', 'bicycling', 'transit']),
});
export const amapDistanceInput = z.strictObject({
  origins: z.array(endpoint).min(1).max(10), destination: endpoint,
  mode: z.enum(['straight', 'driving', 'walking']),
});
export const amapTrafficInput = z.strictObject({
  southwest: amapGcjPoint, northeast: amapGcjPoint, level: z.number().int().min(1).max(6).default(5),
});
export const amapDrivingInput = z.strictObject({
  origin: objectRefSchema, destination: objectRefSchema,
});
export const amapGeocodeInput = mapAddress;
export const amapPointType = 'AmapQueryPoint';
export const amapRouteOptionType = 'AmapRouteOption';
export const amapDistanceLegType = 'AmapDistanceLeg';
export const amapAreaType = 'AmapTrafficArea';
export const amapDrivingEstimateType = 'AmapDrivingEstimate';
export const observeAmapDrivingAction = 'ObserveAmapDrivingTime';
export const observeAmapDrivingFunction = 'observeAmapDrivingTime';

const display = { id: sha256Digest, name: label };
export const amapPointEvidence = evidenceOf(['live_readonly', 'provider_mock', 'pa_reported', 'synthetic']);
export const amapPointRecord = z.strictObject({
  ...display,
  coordinates: coordinatesSchema,
  coordinateSystem: z.literal('gcj02'),
  city: label.optional(),
  address: label.optional(),
  ...areaCodes,
  pointOrigin: z.enum(['caller_provided', 'amap_geocode']),
  evidence: amapPointEvidence,
});
export const amapRouteOptionRecord = z.strictObject({
  ...display, rank: metric, distanceMeters: metric, durationSeconds: metric,
  lines: z.array(label).max(20).optional(),
});
export const amapDistanceLegRecord = z.strictObject({
  ...display, originIndex: metric, distanceMeters: metric, durationSeconds: metric.nullable(),
});
export const amapTrafficAreaRecord = z.strictObject({
  ...display, southwest: coordinatesSchema, northeast: coordinatesSchema, coordinateSystem: z.literal('gcj02'),
});
const actionResult = {
  ...display, provider: z.literal('Amap'), observedAt: isoTimestamp, inputDigest: sha256Digest, resultDigest: sha256Digest,
};
export const amapRouteRecord = z.strictObject({ ...actionResult, mode: amapRouteInput.shape.mode });
export const amapDistanceRecord = z.strictObject({ ...actionResult, mode: amapDistanceInput.shape.mode });
export const amapTrafficRecord = z.strictObject({
  ...actionResult, status: z.enum(['unknown', 'clear', 'slow', 'congested']),
  description: z.string().max(2000).nullable(), roadCount: metric,
});
export const amapGeocodeRecord = z.strictObject({ ...actionResult });
export const amapDrivingEstimateRecord = z.strictObject({
  ...actionResult,
  durationSeconds: positiveInt,
  distanceMeters: metric,
  expiresAt: isoTimestamp,
  evidence: serviceEvidence,
});
export const amapObservationRef = z.strictObject({ observation: objectRefSchema });
const pointResult = amapPointRecord.extend({ ref: objectRefSchema });
export const amapObservationResult = z.discriminatedUnion('kind', [
  amapObservationRef.extend({ kind: z.literal('route'), data: amapRouteRecord, origin: pointResult,
    destination: pointResult, options: z.array(amapRouteOptionRecord).max(5) }),
  amapObservationRef.extend({ kind: z.literal('distance'), data: amapDistanceRecord, destination: pointResult,
    legs: z.array(amapDistanceLegRecord.extend({ origin: pointResult })).max(10) }),
  amapObservationRef.extend({ kind: z.literal('traffic'), data: amapTrafficRecord, area: amapTrafficAreaRecord }),
  amapObservationRef.extend({ kind: z.literal('geocode'), data: amapGeocodeRecord, candidates: z.array(pointResult).max(20) }),
  amapObservationRef.extend({ kind: z.literal('driving'), data: amapDrivingEstimateRecord, origin: pointResult,
    destination: pointResult }),
]);

export const amapObservations = {
  route: { type: 'AmapRouteObservation', iface: 'MapRoutePlanning', action: 'PlanAmapRoute', alias: 'plan',
    fn: 'planAmapRoute', input: amapRouteInput, record: amapRouteRecord, description: 'Plan walking, driving, cycling or transit between exact points and link the supplier alternatives.' },
  distance: { type: 'AmapDistanceObservation', iface: 'MapDistanceMeasurement', action: 'MeasureAmapDistances', alias: 'measure',
    fn: 'measureAmapDistances', input: amapDistanceInput, record: amapDistanceRecord, description: 'Measure how far several known points are from the same destination.' },
  traffic: { type: 'AmapTrafficObservation', iface: 'MapTrafficInspection', action: 'InspectAmapTraffic', alias: 'inspect',
    fn: 'inspectAmapTraffic', input: amapTrafficInput, record: amapTrafficRecord, description: 'Read a bounded rectangle’s traffic condition from Amap.' },
  geocode: { type: 'AmapGeocodeObservation', iface: 'MapAddressResolution', action: 'ResolveAmapAddress', alias: 'geocode',
    fn: 'resolveAmapAddress', input: amapGeocodeInput, record: amapGeocodeRecord, description: 'Find and link candidate points for an address without choosing a candidate on the caller’s behalf.' },
} as const;

const families = Object.values(amapObservations);
export const amapObservationLinks = {
  routeOrigin: 'AmapRouteOrigin', routeDestination: 'AmapRouteDestination', routeOptions: 'AmapRouteOptions',
  distanceDestination: 'AmapDistanceDestination', distanceLegs: 'AmapDistanceLegs', legOrigin: 'AmapDistanceLegOrigin',
  trafficArea: 'AmapTrafficSurveyArea', geocodeCandidates: 'AmapGeocodeCandidates',
  drivingOrigin: 'AmapDrivingOrigin', drivingDestination: 'AmapDrivingDestination',
} as const;
const { route, distance, traffic, geocode } = amapObservations;
const links = [
  defineLink({ apiName: amapObservationLinks.routeOrigin, description: 'The origin location of this Amap route observation.',
    from: { type: route.type, name: 'origin', cardinality: 'one' }, to: { type: amapPointType, name: 'routeOrigins', cardinality: 'many' } }),
  defineLink({ apiName: amapObservationLinks.routeDestination, description: 'The destination location of this Amap route observation.',
    from: { type: route.type, name: 'destination', cardinality: 'one' }, to: { type: amapPointType, name: 'routeDestinations', cardinality: 'many' } }),
  defineLink({ apiName: amapObservationLinks.routeOptions, description: 'The route options returned in this Amap route observation.',
    from: { type: route.type, name: 'options', cardinality: 'many' }, to: { type: amapRouteOptionType, name: 'routeObservation', cardinality: 'one' } }),
  defineLink({ apiName: amapObservationLinks.distanceDestination, description: 'The destination location of this Amap distance observation.',
    from: { type: distance.type, name: 'destination', cardinality: 'one' }, to: { type: amapPointType, name: 'distanceDestinations', cardinality: 'many' } }),
  defineLink({ apiName: amapObservationLinks.distanceLegs, description: 'The measured legs of this Amap distance observation.',
    from: { type: distance.type, name: 'legs', cardinality: 'many' }, to: { type: amapDistanceLegType, name: 'distanceObservation', cardinality: 'one' } }),
  defineLink({ apiName: amapObservationLinks.legOrigin, description: 'The origin location of this Amap distance leg.',
    from: { type: amapDistanceLegType, name: 'origin', cardinality: 'one' }, to: { type: amapPointType, name: 'distanceOrigins', cardinality: 'many' } }),
  defineLink({ apiName: amapObservationLinks.trafficArea, description: 'The surveyed rectangle of this Amap traffic observation.',
    from: { type: traffic.type, name: 'area', cardinality: 'one' }, to: { type: amapAreaType, name: 'trafficObservation', cardinality: 'one' } }),
  defineLink({ apiName: amapObservationLinks.geocodeCandidates, description: 'The candidate locations returned by this Amap geocode observation.',
    from: { type: geocode.type, name: 'candidates', cardinality: 'many' }, to: { type: amapPointType, name: 'geocodes', cardinality: 'many' } }),
  defineLink({ apiName: amapObservationLinks.drivingOrigin, description: 'The origin location of this Amap driving estimate.',
    from: { type: amapDrivingEstimateType, name: 'origin', cardinality: 'one' }, to: { type: amapPointType, name: 'drivingOrigins', cardinality: 'many' } }),
  defineLink({ apiName: amapObservationLinks.drivingDestination, description: 'The destination location of this Amap driving estimate.',
    from: { type: amapDrivingEstimateType, name: 'destination', cardinality: 'one' }, to: { type: amapPointType, name: 'drivingDestinations', cardinality: 'many' } }),
];
const objectTypes = [
  defineObject({
    apiName: amapPointType,
    displayName: '高德地点坐标',
    description: 'An Amap GCJ-02 location point implementing the canonical Location Interface.',
    schema: amapPointRecord,
    propertyOverrides: {
      coordinates: { struct: { type: 'Coordinates' } },
      // Keep minLength: 1 alongside const so schemaSubset proves compatibility with Location.coordinateSystem.
      coordinateSystem: { schema: { type: 'string', const: 'gcj02', minLength: 1 } },
    },
    extraProperties: {
      location: {
        description: 'Native explicit-CRS geopoint (GCJ-02) for Rust R-Tree spatial queries.',
        required: false,
        schema: geopointJsonSchema,
      },
    },
    interfaces: {
      Location: {
        properties: identityMap(['name', 'city', 'address', 'coordinates', 'coordinateSystem']),
        links: {},
        actions: {},
      },
    },
  }),
  defineObject({
    apiName: amapRouteOptionType,
    displayName: '高德路线方案',
    description: 'One route alternative returned by an Amap route planning observation.',
    schema: amapRouteOptionRecord,
  }),
  defineObject({
    apiName: amapDistanceLegType,
    displayName: '高德距离测量结果',
    description: 'One origin-to-destination leg returned by an Amap distance measurement observation.',
    schema: amapDistanceLegRecord,
  }),
  defineObject({
    apiName: amapAreaType,
    displayName: '高德路况查询区域',
    description: 'A bounded GCJ-02 geographic rectangle surveyed for Amap traffic conditions.',
    schema: amapTrafficAreaRecord,
    propertyOverrides: {
      southwest: { struct: { type: 'Coordinates' } },
      northeast: { struct: { type: 'Coordinates' } },
    },
    extraProperties: {
      bounds: {
        description: 'Native explicit-CRS geoshape polygon (GCJ-02) for Rust R-Tree spatial containment queries.',
        required: false,
        schema: geoshapeJsonSchema,
      },
    },
  }),
  defineObject({
    apiName: amapDrivingEstimateType,
    displayName: '高德驾车车程估算',
    description: 'An Amap driving duration and distance observation between two Locations, implementing DrivingEstimate.',
    schema: amapDrivingEstimateRecord,
    interfaces: {
      DrivingEstimate: {
        properties: identityMap(['name', 'durationSeconds', 'distanceMeters', 'observedAt', 'expiresAt', 'evidence']),
        links: { origin: 'origin', destination: 'destination' },
        actions: {
          observe: {
            action: observeAmapDrivingAction,
            parameters: { origin: 'origin', destination: 'destination' },
          },
        },
      },
    },
  }),
  ...families.map(item => defineObject({
    apiName: item.type,
    displayName: item.action,
    description: item.description,
    schema: item.record,
    interfaces: {
      [item.iface]: {
        properties: { name: 'name' },
        links: Object.fromEntries(links.filter(link => link.from.type === item.type).map(link => [link.from.name, link.from.name])),
        actions: { [item.alias]: { action: item.action, parameters: identityMap(Object.keys(item.input.shape)) } },
      },
    },
  })),
];
const dependencies = {
  objectTypes: objectTypes.map(type => type.apiName),
  interfaceTypes: ['Location', 'DrivingEstimate'],
  linkTypes: links.map(link => link.apiName),
};
const drivingDescription = 'Read current Amap driving duration and distance between two Locations with explicit GCJ-02 or WGS-84 coordinates.';

export const amapObservationDefinition: Pick<OntologyDocument, 'objectTypes' | 'interfaceTypes' | 'linkTypes' | 'functionTypes' | 'actionTypes'> = {
  objectTypes,
  interfaceTypes: families.map(item => ({
    apiName: item.iface, description: item.description, properties: defineProperties({ name: label }), optionalProperties: [],
    links: Object.fromEntries(links.filter(link => link.from.type === item.type).map(link =>
      [link.from.name, { target: link.to.type === amapPointType ? 'Location' : link.to.type, cardinality: link.from.cardinality, required: true }])),
    actions: { [item.alias]: { parameters: json(item.input), objectParameters: {}, required: true } },
  })),
  linkTypes: links,
  actionTypes: [
    ...families.map(item => ({
      apiName: item.action, function: item.fn, description: item.description,
      parameters: json(item.input), objectParameters: {}, submissionCriteria: [],
    })),
    {
      apiName: observeAmapDrivingAction,
      function: observeAmapDrivingFunction,
      description: drivingDescription,
      parameters: json(amapDrivingInput),
      objectParameters: { origin: 'Location', destination: 'Location' },
      submissionCriteria: [],
    },
  ],
  functionTypes: [
    ...families.map(item => ({
      apiName: item.fn, source: 'Amap', description: item.description, dependencies,
      parameters: json(item.input), returns: json(objectRefSchema), edits: true,
    })),
    {
      apiName: observeAmapDrivingFunction, source: 'Amap', description: drivingDescription, dependencies,
      parameters: json(amapDrivingInput), returns: json(objectRefSchema), edits: true,
    },
    {
      apiName: 'readAmapObservation', description: 'Read the original Amap observation and its linked points and results.',
      parameters: json(amapObservationRef), returns: json(amapObservationResult), dependencies,
    },
  ],
};
export const amapTypeGroup = {
  apiName: 'Maps',
  displayName: '地图与地理',
  description: 'Amap geocoding, routing, distance, traffic and driving observations',
  objectTypes: amapObservationDefinition.objectTypes.map(type => type.apiName),
};
export const amapObservationAccountResources = new Set([
  'Eigos/source/Amap',
  ...amapObservationDefinition.objectTypes.map(type => 'Eigos/object/' + type.apiName),
  ...amapObservationDefinition.functionTypes.map(type => 'Eigos/function/' + type.apiName),
  ...amapObservationDefinition.actionTypes.map(type => 'Eigos/action/' + type.apiName),
]);
