import { z } from 'zod';
import { geopointJsonSchema, geopointSchema } from './geospatial.js';
import {
  defineLink,
  defineObject,
  jsonSchema as json,
  nonNegativeInt,
  positiveInt,
  sha256Digest,
  trimmedText,
} from './primitives.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';
import type { Classification } from './classification.js';

export const personalPlaceType = 'PersonalPlace';
export const personalPlaceVersionType = 'PersonalPlaceVersion';
export const personalPlaceHistoryLink = 'PersonalPlaceVersions';
export const currentPersonalPlaceVersionLink = 'PersonalPlaceCurrentVersion';
export const savePersonalPlace = 'SavePersonalPlace';
export const personalPlaceEdit = 'savePersonalPlace';
export const attachPersonalPlaceLocationAction = 'AttachPersonalPlaceLocation';
export const attachPersonalPlaceLocationFunction = 'attachPersonalPlaceLocation';
export const attachPersonalPlaceLocationInput = z.strictObject({
  version: objectRefSchema,
  expectedRevision: z.number().int().positive(),
  location: geopointSchema,
});
export const personalPlaceRole = z.enum(['home', 'work']);
export const privateLocation: Classification = { sensitivity: 'CONFIDENTIAL', compartments: [] };
export const placeAddress = trimmedText(240);
export const placeCity = trimmedText(100);
export const placeKey = sha256Digest;
export const personalPlaceRef = z.strictObject({ type: z.literal(personalPlaceType), id: placeKey });
export const personalPlaceInput = z.strictObject({
  role: personalPlaceRole,
  address: placeAddress,
  city: placeCity,
  confirmed: z.literal(true),
  expectedRevision: nonNegativeInt,
});
const placeIdentity = { id: placeKey, name: z.enum(['家', '公司']), role: personalPlaceRole };
export const personalPlaceRecord = z.strictObject({ ...placeIdentity, currentVersionNumber: positiveInt });

export const personalPlaceVersionRef = z.strictObject({ type: z.literal(personalPlaceVersionType), id: placeKey });
export const personalPlaceVersionRecord = z.strictObject({
  ...placeIdentity, version: positiveInt, address: placeAddress, city: placeCity,
});
const description = 'Save an address explicitly confirmed by the owner for future tasks. Use expectedRevision 0 for a new place, or the revision of the address being replaced.';
export const personalPlaceDefinition: Pick<OntologyDocument, 'objectTypes' | 'linkTypes' | 'actionTypes' | 'functionTypes'> = {
  objectTypes: [
    defineObject({
      apiName: personalPlaceType, displayName: '个人常用地点', description: 'An owner-scoped role with a current confirmed address version.',
      schema: personalPlaceRecord,
    }),
    defineObject({
      apiName: personalPlaceVersionType, displayName: '常用地点版本',
      description: 'An immutable, owner-confirmed version of a personal place address.',
      schema: personalPlaceVersionRecord,
      propertyOverrides: {
        address: { classification: privateLocation },
        city: { classification: privateLocation },
      },
      extraProperties: {
        location: {
          description: 'Owner-confirmed explicit-CRS geopoint for private spatial queries.',
          required: false,
          schema: geopointJsonSchema,
          classification: privateLocation,
        },
      },
    }),
  ],
  linkTypes: [
    defineLink({
      apiName: personalPlaceHistoryLink, description: 'All confirmed versions of this personal place.',
      from: { type: personalPlaceType, name: 'versions', cardinality: 'many' },
      to: { type: personalPlaceVersionType, name: 'place', cardinality: 'one' },
    }),
    defineLink({
      apiName: currentPersonalPlaceVersionLink, description: 'The currently confirmed address version.',
      from: { type: personalPlaceType, name: 'currentVersion', cardinality: 'one' },
      to: { type: personalPlaceVersionType, name: 'currentFor', cardinality: 'one' },
    }),
  ],
  actionTypes: [{
    apiName: savePersonalPlace, description, parameters: json(personalPlaceInput),
    objectParameters: {}, submissionCriteria: [], function: personalPlaceEdit, classification: privateLocation,
  }, {
    apiName: attachPersonalPlaceLocationAction,
    description: 'Attach a verified explicit-CRS geopoint to an existing owner-confirmed PersonalPlaceVersion.',
    parameters: json(attachPersonalPlaceLocationInput),
    objectParameters: { version: personalPlaceVersionType },
    submissionCriteria: [],
    function: attachPersonalPlaceLocationFunction,
    classification: privateLocation,
  }],
  functionTypes: [{
    apiName: personalPlaceEdit, description, parameters: json(personalPlaceInput), returns: json(personalPlaceRef),
    dependencies: { objectTypes: [personalPlaceType, personalPlaceVersionType],
      linkTypes: [personalPlaceHistoryLink, currentPersonalPlaceVersionLink] }, edits: true, classification: privateLocation,
  }, {
    apiName: attachPersonalPlaceLocationFunction,
    description: 'Attach a verified explicit-CRS geopoint to an existing owner-confirmed PersonalPlaceVersion.',
    parameters: json(attachPersonalPlaceLocationInput),
    returns: json(personalPlaceVersionRef),
    dependencies: { objectTypes: [personalPlaceVersionType] },
    edits: true,
    classification: privateLocation,
  }],
};
