import { Conflict } from '../core/identity.js';
import { amapAreaType, amapPointType } from '../ontology/amap-observations.js';
import { geopointSchema, geoshapeSchema } from '../ontology/geospatial.js';
import {
  findAmapPointsInTrafficAreaInput,
  findNearbyAmapPointsInput,
  spatialPointListSchema,
} from '../ontology/spatial-search.js';
import type { FunctionHandler } from '../runtime/functions.js';

export function spatialSearchFunctions(): ReadonlyMap<string, FunctionHandler> {
  return new Map<string, FunctionHandler>([
    [
      'findNearbyAmapPoints',
      async (raw, { objects }) => {
        const { center, radiusMeters, limit } = findNearbyAmapPointsInput.parse(raw);
        const page = await objects.query({
          type: amapPointType,
          where: {},
          filter: {
            property: 'location',
            op: 'withinDistanceMeters',
            crs: center.crs,
            lat: center.lat,
            lng: center.lng,
            meters: radiusMeters,
          },
          limit,
        });
        return spatialPointListSchema.parse({
          items: page.items.flatMap(item => {
            const loc = geopointSchema.safeParse(item.properties.location);
            if (!loc.success) return [];
            return [{
              ref: item.ref,
              name: String(item.properties.name),
              location: loc.data,
              ...(typeof item.properties.address === 'string' ? { address: item.properties.address } : {}),
            }];
          }),
        });
      },
    ],
    [
      'findAmapPointsInTrafficArea',
      async (raw, { objects }) => {
        const { area, limit } = findAmapPointsInTrafficAreaInput.parse(raw);
        if (area.type !== amapAreaType) {
          throw new Conflict('Reference an AmapTrafficArea object');
        }
        const areaObj = await objects.read(area);
        const bounds = geoshapeSchema.safeParse(areaObj.properties.bounds);
        if (!bounds.success || (bounds.data.type !== 'Polygon' && bounds.data.type !== 'MultiPolygon')) {
          throw new Conflict('The AmapTrafficArea has no native polygon bounds');
        }
        const polygon = bounds.data.type === 'Polygon'
          ? { type: 'Polygon' as const, coordinates: bounds.data.coordinates }
          : { type: 'MultiPolygon' as const, coordinates: bounds.data.coordinates };
        const page = await objects.query({
          type: amapPointType,
          where: {},
          filter: {
            property: 'location',
            op: 'withinPolygon',
            crs: bounds.data.crs,
            polygon,
          },
          limit,
        });
        return spatialPointListSchema.parse({
          items: page.items.flatMap(item => {
            const loc = geopointSchema.safeParse(item.properties.location);
            if (!loc.success) return [];
            return [{
              ref: item.ref,
              name: String(item.properties.name),
              location: loc.data,
              ...(typeof item.properties.address === 'string' ? { address: item.properties.address } : {}),
            }];
          }),
        });
      },
    ],
  ]);
}
