import { z } from 'zod';
import { amapAreaType, amapPointType } from './amap-observations.js';
import { geopointSchema } from './geospatial.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';
import { json } from './service-contracts.js';

export const findNearbyAmapPointsInput = z.strictObject({
  center: geopointSchema,
  radiusMeters: z.number().finite().positive().max(100_000),
  limit: z.number().int().min(1).max(100).default(25),
});

export const findAmapPointsInTrafficAreaInput = z.strictObject({
  area: objectRefSchema,
  limit: z.number().int().min(1).max(100).default(25),
});

export const spatialPointHitSchema = z.strictObject({
  ref: objectRefSchema,
  name: z.string(),
  location: geopointSchema,
  address: z.string().optional(),
});

export const spatialPointListSchema = z.strictObject({
  items: z.array(spatialPointHitSchema),
});

export const spatialSearchDefinition: Pick<OntologyDocument, 'functionTypes'> = {
  functionTypes: [
    {
      apiName: 'findNearbyAmapPoints',
      description: 'Find authorized AmapQueryPoint objects within a radius using native explicit-CRS spatial queries (Rust R-Tree pushdown; cross-CRS is rejected).',
      parameters: json(findNearbyAmapPointsInput),
      returns: json(spatialPointListSchema),
      dependencies: { objectTypes: [amapPointType] },
    },
    {
      apiName: 'findAmapPointsInTrafficArea',
      description: 'Find authorized AmapQueryPoint objects located inside an AmapTrafficArea native geoshape polygon.',
      parameters: json(findAmapPointsInTrafficAreaInput),
      returns: json(spatialPointListSchema),
      dependencies: { objectTypes: [amapAreaType, amapPointType] },
    },
  ],
};
