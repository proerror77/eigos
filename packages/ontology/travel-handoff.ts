import { z } from 'zod';
import {
  defineLink,
  defineObject,
  isoTimestamp,
  jsonSchema,
  positiveInt,
  serviceEvidence,
} from './primitives.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';
import { flightFacts, fliggyAccessMode, fliggyHotelFacts } from './service-contracts.js';

export const travelHandoffType = 'FliggyTravelOfferHandoff';
export const fliggyHandoffKinds = {
  hotel: { offer: 'FliggyHotelOffer', search: 'FliggyHotelSearch' },
  flight: { offer: 'FliggyFlightOffer', search: 'FliggyFlightSearch' },
} as const;
export const selectTravelOffer = z.strictObject({ offer: objectRefSchema, search: objectRefSchema });
export const readTravelHandoff = z.strictObject({ handoff: objectRefSchema });
export const travelHandoffResult = selectTravelOffer.extend({
  handoff: objectRefSchema,
  provider: z.literal('Fliggy'),
  accessMode: fliggyAccessMode,
  observedAt: isoTimestamp,
  expiresAt: isoTimestamp,
  evidence: serviceEvidence,
  status: z.literal('ready_for_review'),
  url: z.url().max(2000),
  selection: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('hotel'), details: fliggyHotelFacts.omit({ url: true }) }),
    z.strictObject({ kind: z.literal('flight'), details: flightFacts.omit({ url: true }) }),
  ]),
});
const fields = {
  id: z.string(),
  name: z.string(),
  kind: z.enum(['hotel', 'flight']),
  offerRevision: positiveInt,
  searchRevision: positiveInt,
};
const links = Object.entries(fliggyHandoffKinds).flatMap(([kind, types]) =>
  (['offer', 'search'] as const).map((role) => defineLink({
    apiName: types[role] + 'TravelHandoff',
    description: 'Selected FlyAI ' + kind + ' ' + role + ' for this handoff.',
    from: {
      type: travelHandoffType,
      name: kind + (role === 'offer' ? 'Offer' : 'Search'),
      cardinality: 'one',
    },
    to: { type: types[role], name: 'travelHandoffs', cardinality: 'many' },
  })),
);
const dependencies = {
  objectTypes: [travelHandoffType, ...Object.values(fliggyHandoffKinds).flatMap((x) => [x.offer, x.search])],
  interfaceTypes: ['ServiceOffering', 'ServiceSearchResult'],
  linkTypes: [...links.map((x) => x.apiName), ...Object.values(fliggyHandoffKinds).map((x) => x.offer + 'Source')],
};
const sourceParameters = { offer: 'ServiceOffering', search: 'ServiceSearchResult' };
export const travelHandoffDefinition: Pick<
  OntologyDocument,
  'objectTypes' | 'interfaceTypes' | 'linkTypes' | 'functionTypes' | 'actionTypes'
> = {
  interfaceTypes: [
    {
      apiName: 'TravelOfferSelection',
      description: 'Prepare a customer review of one available supplier offer and its exact search receipt.',
      properties: { name: { description: 'Selection name', required: true, schema: { type: 'string' } } },
      optionalProperties: [],
      links: {},
      actions: {
        prepare: { parameters: jsonSchema(selectTravelOffer), objectParameters: sourceParameters, required: true },
      },
    },
  ],
  objectTypes: [
    defineObject({
      apiName: travelHandoffType,
      displayName: 'Selected FlyAI travel offer',
      description: 'A selection of one dated offer and its original source page for customer review in Fliggy.',
      shape: fields,
      interfaces: {
        TravelOfferSelection: {
          properties: { name: 'name' },
          links: {},
          actions: {
            prepare: { action: 'PrepareFliggyTravelHandoff', parameters: { offer: 'offer', search: 'search' } },
          },
        },
      },
    }),
  ],
  linkTypes: links,
  functionTypes: [
    {
      apiName: 'prepareFliggyTravelHandoff',
      description: 'Pin a selected FlyAI offer and its source receipt for a customer handoff.',
      parameters: jsonSchema(selectTravelOffer),
      returns: jsonSchema(objectRefSchema),
      edits: true,
      source: 'Fliggy',
      dependencies,
    },
    {
      apiName: 'readFliggyTravelHandoff',
      description: 'Recheck a dated FlyAI selection and return its supplier detail link and displayed price.',
      parameters: jsonSchema(readTravelHandoff),
      returns: jsonSchema(travelHandoffResult),
      source: 'Fliggy',
      dependencies,
    },
  ],
  actionTypes: [
    {
      apiName: 'PrepareFliggyTravelHandoff',
      description:
        'Prepare the supplier-provided hotel or flight detail link for buyer review. Supports FlyAI trial search without a supplier login.',
      parameters: jsonSchema(selectTravelOffer),
      objectParameters: sourceParameters,
      submissionCriteria: [],
      function: 'prepareFliggyTravelHandoff',
    },
  ],
};
