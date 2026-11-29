import { z } from 'zod';
import { classificationSchema } from './classification.js';
import {
  didiImmediateRideDefinition,
  immediateApprovalLink,
  immediateRideInterface,
  immediateRideType,
} from './didi-immediate-ride.js';
import { pickupCoordinateEvidence } from './maps.js';
import {
  currentPersonalPlaceVersionLink,
  personalPlaceRef,
  personalPlaceType,
  personalPlaceVersionRef,
  personalPlaceVersionType,
  privateLocation,
} from './personal-places.js';
import {
  defineLink,
  defineObject,
  defineProperties,
  evidenceOf,
  identityMap,
  jsonSchema,
  positiveInt,
  type OntologySlice,
} from './primitives.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';

export const rideEndpoints = ['origin', 'destination'] as const;
export const estimateWithEndpoints = 'EstimateRideWithEndpoints';
export const prepareWithEndpoints = 'prepareRideInquiryWithEndpoints';
export const bookWithEndpoints = 'BookDidiRideWithEndpoints';
export const bookWithEndpointsFunction = 'bookDidiRideWithEndpoints';
export const immediateRideRouteLink = 'ImmediateRideRoute';

const revision = positiveInt;
export const savedRideEndpoint = z.strictObject({ place: personalPlaceRef, revision });
const resolvedPersonalEndpoint = savedRideEndpoint.extend({ snapshot: personalPlaceVersionRef, version: revision });
export const resolvedRideEndpoints = z.strictObject({
  origin: objectRefSchema, destination: objectRefSchema,
  pickup: pickupCoordinateEvidence.optional(),
  originPersonalPlace: resolvedPersonalEndpoint.optional(), destinationPersonalPlace: resolvedPersonalEndpoint.optional(),
});
export type ResolvedRideEndpoints = z.infer<typeof resolvedRideEndpoints>;

export const ridePersonalPlaceRevisions = z.strictObject({
  origin: revision.optional(), destination: revision.optional(),
});

export const ridePersonalPlaceLinks: OntologyDocument['linkTypes'] = rideEndpoints.map(side => defineLink({
  apiName: side === 'origin' ? 'RouteOriginPersonalPlace' : 'RouteDestinationPersonalPlace',
  description: 'The confirmed personal place used for this route endpoint at the revision recorded on the route.',
  classification: privateLocation,
  from: { type: 'Route', name: side + 'PersonalPlace', cardinality: 'one' },
  to: { type: personalPlaceVersionType, name: side === 'origin' ? 'departures' : 'arrivals', cardinality: 'many' },
}));

export const routeDrivingEstimateSchema = jsonSchema(z.strictObject({
  distanceMeters: z.number().int().nonnegative(),
  durationSeconds: z.number().int().positive(),
  bindingId: z.string(),
  authorityId: z.string(),
  receiptDigest: z.string(),
  observedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  evidence: evidenceOf(['live_readonly', 'provider_mock', 'synthetic']),
}).nullable());

export const routeEvidenceSchemas = {
  pickup: jsonSchema(pickupCoordinateEvidence),
  drivingEstimate: routeDrivingEstimateSchema,
};

export const actionConfirmationObject = defineObject({
  apiName: 'ActionConfirmation',
  displayName: 'Action confirmation',
  description: 'Human input required to continue an original Ontology Action invocation',
  properties: {
    id: { description: 'Original Action request ID', schema: { type: 'string' }, required: true },
    name: { description: 'Action awaiting human input', schema: { type: 'string' }, required: true },
    taskId: { description: 'Original EIGOS task', schema: { type: 'string', format: 'uuid' }, required: true },
    inputRequestId: { description: 'ID of the latest input request', schema: { type: 'string', format: 'uuid' }, required: false },
    inputPurpose: {
      description: 'Purpose of the latest input request',
      schema: { type: 'string', enum: ['input', 'observation', 'authorization', 'execution-result'] },
      required: false,
    },
    inputCapability: { description: 'Capability of the latest input request', schema: { type: 'string' }, required: false },
    state: {
      description: 'Input processing state; confirmed records accepted input',
      schema: { type: 'string', enum: ['awaiting-input', 'confirmed', 'completed', 'canceled', 'failed'] },
      required: true,
    },
  },
});

export interface DidiInteractiveComposition {
  slice: OntologySlice;
  clueInquiryMapping: OntologyDocument['objectTypes'][number]['interfaces'][string];
  routeExtraProperties: OntologyDocument['objectTypes'][number]['properties'];
  placeExtraProperties: OntologyDocument['objectTypes'][number]['properties'];
}

/**
 * Declaratively builds the layered DiDi interactive-quote, personal-endpoint, immediate-booking,
 * and human-confirmation extensions on top of the baseline `ride.json` contracts using real
 * `RideInquiryBase` Interface inheritance (zero `structuredClone` Interface duplication).
 */
export function buildDidiInteractiveComposition(rideDoc: OntologyDocument): DidiInteractiveComposition {
  const completeRideFunction = rideDoc.functionTypes.find(fn => fn.apiName === 'prepareRideInquiry')!;
  const completeQuote = rideDoc.actionTypes.find(action => action.apiName === 'EstimateRide')!;
  const readEstimates = rideDoc.functionTypes.find(fn => fn.apiName === 'readRideEstimates')!;
  const baseInquiryMapping = rideDoc.objectTypes.find(type => type.apiName === 'RideRequest')!.interfaces.RideInquiry!;

  const interactiveRideResult = structuredClone(readEstimates);
  interactiveRideResult.apiName = 'readInteractiveRideEstimate';
  interactiveRideResult.description = 'Return the fare, pickup coordinate evidence, and driving estimate of the original interactive RideRequest.';
  const resultRoute = (interactiveRideResult.returns.properties as Record<string, { properties: Record<string, unknown> }>).route!;
  Object.assign(resultRoute.properties, routeEvidenceSchemas);

  const landmark = { type: 'string', minLength: 3, maxLength: 200, description: 'Named nearby landmark supplied by the user' };
  const quoteParameters: Record<string, unknown> = {
    ...completeRideFunction.parameters,
    properties: {
      ...(completeRideFunction.parameters.properties as Record<string, unknown>),
      originLandmark: landmark,
      destinationLandmark: landmark,
    },
    required: [],
  };
  const endpointParameters: Record<string, unknown> = {
    ...quoteParameters,
    properties: {
      ...(quoteParameters.properties as Record<string, unknown>),
      originPersonalPlace: jsonSchema(savedRideEndpoint),
      destinationPersonalPlace: jsonSchema(savedRideEndpoint),
    },
  };
  const extraEndpointDependencies = {
    objectTypes: [personalPlaceType, personalPlaceVersionType, 'Route', 'Place'],
    linkTypes: ['RouteOrigin', 'RouteDestination', currentPersonalPlaceVersionLink, ...ridePersonalPlaceLinks.map(link => link.apiName)],
  };

  const prepareWithClues: OntologyDocument['functionTypes'][number] = {
    ...completeRideFunction,
    apiName: 'prepareRideInquiryWithPlaceClues',
    parameters: quoteParameters,
    dependencies: {
      ...completeRideFunction.dependencies,
      functions: [...(completeRideFunction.dependencies?.functions ?? []), 'resolveRidePickup'],
    },
    description: 'Prepare a ride estimate using an explicit pickup or the original PA’s current phone location. Prompt for a missing destination on the original task.',
  };
  const quoteWithClues: OntologyDocument['actionTypes'][number] = {
    ...completeQuote,
    apiName: 'EstimateRideWithPlaceClues',
    parameters: quoteParameters,
    function: prepareWithClues.apiName,
    description: 'Check the driving route and fare. Use a named pickup if the user supplied one. Omit origin to request current device location from the original PA and verify GCJ-02. If the user did not specify a destination, omit it and let the Action ask. Supply named landmarks separately.',
  };
  const estimateEndpointDescription = 'Estimate the fare from named places, saved personal place references and revisions, or the original PA’s current pickup.';
  const prepareEndpointsFn: OntologyDocument['functionTypes'][number] = {
    ...prepareWithClues,
    apiName: prepareWithEndpoints,
    description: estimateEndpointDescription,
    parameters: endpointParameters,
    dependencies: {
      ...prepareWithClues.dependencies,
      objectTypes: [...new Set([...(prepareWithClues.dependencies?.objectTypes ?? []), ...extraEndpointDependencies.objectTypes])],
      linkTypes: [...new Set([...(prepareWithClues.dependencies?.linkTypes ?? []), ...extraEndpointDependencies.linkTypes])],
    },
  };
  const estimateEndpointsAction: OntologyDocument['actionTypes'][number] = {
    ...quoteWithClues,
    apiName: estimateWithEndpoints,
    function: prepareWithEndpoints,
    description: estimateEndpointDescription,
    parameters: endpointParameters,
  };

  // Real Interface inheritance via RideInquiryBase (no structuredClone duplication).
  const clueInquiryInterface: OntologyDocument['interfaceTypes'][number] = {
    apiName: 'RideInquiryWithPlaceClues',
    extends: ['RideInquiryBase'],
    description: quoteWithClues.description,
    properties: {},
    optionalProperties: [],
    links: {},
    actions: {
      estimate: { parameters: quoteParameters, objectParameters: {}, required: true },
      estimateWithEndpoints: { parameters: endpointParameters, objectParameters: {}, required: false },
    },
  };

  const quoteParamNames = Object.keys(quoteParameters.properties as Record<string, unknown>);
  const endpointParamNames = Object.keys(endpointParameters.properties as Record<string, unknown>);
  const clueInquiryMapping: OntologyDocument['objectTypes'][number]['interfaces'][string] = {
    properties: { ...baseInquiryMapping.properties },
    links: { ...baseInquiryMapping.links },
    actions: {
      estimate: { action: quoteWithClues.apiName, parameters: identityMap(quoteParamNames) },
      estimateWithEndpoints: { action: estimateWithEndpoints, parameters: identityMap(endpointParamNames) },
    },
  };

  const immediateRide = didiImmediateRideDefinition(quoteParameters);
  const bookingInterface = immediateRide.interfaceTypes[0]!;
  const bookingObject = immediateRide.objectTypes[0]!;
  const bookingAction = immediateRide.actionTypes[0]!;
  const bookingFunction = immediateRide.functionTypes[0]!;
  const bookingEndpointDescription = 'Resolve a named, saved or current pickup and a named or saved destination; book after the original PA approves the exact route and fare.';
  const bookEndpointsAction: OntologyDocument['actionTypes'][number] = {
    ...bookingAction,
    apiName: bookWithEndpoints,
    function: bookWithEndpointsFunction,
    parameters: endpointParameters,
    description: bookingEndpointDescription,
  };
  const bookEndpointsFn: OntologyDocument['functionTypes'][number] = {
    ...bookingFunction,
    apiName: bookWithEndpointsFunction,
    parameters: endpointParameters,
    description: bookingEndpointDescription,
    dependencies: {
      ...bookingFunction.dependencies,
      objectTypes: [...new Set([...(bookingFunction.dependencies?.objectTypes ?? []), ...extraEndpointDependencies.objectTypes])],
      linkTypes: [...(bookingFunction.dependencies?.linkTypes ?? []), ...extraEndpointDependencies.linkTypes, immediateRideRouteLink],
    },
  };

  const extendedBookingInterface: OntologyDocument['interfaceTypes'][number] = {
    ...bookingInterface,
    links: { ...bookingInterface.links, route: { target: 'Route', cardinality: 'one', required: false } },
    actions: {
      ...bookingInterface.actions,
      bookWithEndpoints: { parameters: endpointParameters, objectParameters: {}, required: false },
    },
  };
  const extendedBookingObject: OntologyDocument['objectTypes'][number] = {
    ...bookingObject,
    interfaces: {
      ...bookingObject.interfaces,
      [immediateRideInterface]: {
        ...bookingObject.interfaces[immediateRideInterface]!,
        links: { ...bookingObject.interfaces[immediateRideInterface]!.links, route: 'route' },
        actions: {
          ...bookingObject.interfaces[immediateRideInterface]!.actions,
          bookWithEndpoints: { action: bookWithEndpoints, parameters: identityMap(endpointParamNames) },
        },
      },
    },
  };

  const slice: OntologySlice = {
    objectTypes: [extendedBookingObject, actionConfirmationObject],
    interfaceTypes: [clueInquiryInterface, extendedBookingInterface],
    linkTypes: [
      ...immediateRide.linkTypes,
      ...ridePersonalPlaceLinks,
      defineLink({
        apiName: immediateRideRouteLink,
        description: 'The confirmed route used by this immediate DiDi booking.',
        from: { type: immediateRideType, name: 'route', cardinality: 'one' },
        to: { type: 'Route', name: 'immediateRides', cardinality: 'many' },
      }),
      defineLink({
        apiName: immediateApprovalLink,
        description: 'PA input and approval lifecycle for the original immediate ride Action.',
        from: { type: immediateRideType, name: 'approval', cardinality: 'one' },
        to: { type: 'ActionConfirmation', name: 'immediateRide', cardinality: 'one' },
      }),
    ],
    functionTypes: [
      interactiveRideResult,
      prepareWithClues,
      prepareEndpointsFn,
      ...immediateRide.functionTypes,
      bookEndpointsFn,
    ],
    actionTypes: [
      quoteWithClues,
      estimateEndpointsAction,
      ...immediateRide.actionTypes,
      bookEndpointsAction,
    ],
  };

  const routeExtraProperties: OntologyDocument['objectTypes'][number]['properties'] = {
    pickup: {
      description: 'PA pickup coordinate system and conversion evidence',
      schema: routeEvidenceSchemas.pickup,
      required: false,
    },
    drivingEstimate: {
      description: 'DiDi driving estimate, or null when the source did not provide one',
      schema: routeEvidenceSchemas.drivingEstimate,
      required: false,
    },
    ...defineProperties(
      {
        locationClassification: classificationSchema.optional(),
        personalPlaceRevisions: ridePersonalPlaceRevisions.optional(),
      },
      {
        descriptions: {
          locationClassification: 'Data classification of a route using a personal place',
          personalPlaceRevisions: 'Revisions of the confirmed personal endpoints used on this route',
        },
      },
    ),
  };
  const placeExtraProperties: OntologyDocument['objectTypes'][number]['properties'] = defineProperties(
    { locationClassification: classificationSchema.optional() },
    { descriptions: { locationClassification: 'Data classification of a private DiDi point observation' } },
  );

  return { slice, clueInquiryMapping, routeExtraProperties, placeExtraProperties };
}
