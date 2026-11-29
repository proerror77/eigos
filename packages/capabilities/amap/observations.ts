import { z } from 'zod';
import { Conflict, digest, SourceReadFailure } from '../../core/identity.js';
import {
  amapAreaType, amapCityCode, amapDistanceInput, amapDistanceLegRecord, amapDistanceLegType, amapDistanceRecord,
  amapDrivingEstimateRecord, amapDrivingEstimateType, amapDrivingInput, amapGeocodeInput, amapGeocodeRecord,
  amapObservationLinks as links, amapObservationRef, amapObservations as types, amapPointRecord, amapPointType,
  amapRouteInput, amapRouteOptionRecord, amapRouteOptionType, amapRouteRecord, amapTrafficAreaRecord,
  amapTrafficInput, amapTrafficRecord, observeAmapDrivingFunction,
} from '../../ontology/amap-observations.js';
import { coordinatesSchema } from '../../ontology/primitives.js';
import type { ObjectData, ObjectRef } from '../../ontology/schema.js';
import type { FunctionContext, FunctionHandler } from '../../runtime/functions.js';
import type { ObjectCreateInput, Objects } from '../../runtime/objects.js';
import type { AmapClient, AmapResolver } from './client.js';
import { geocodeCandidate, toAmapPoint } from './functions.js';

type Graph = FunctionContext['objects'];
type Point = z.infer<typeof amapPointRecord>;
type Endpoint = z.infer<typeof amapRouteInput>['origin'];
type ConfirmedPoint = { point: Omit<Point, 'id'>; original?: ObjectData };
const number = z.union([z.number(), z.string().regex(/^\d+(?:\.\d+)?$/).transform(Number)]).pipe(z.number().nonnegative());
const whole = number.transform(Math.round);
const coordsText = ({ lat, lng }: { lat: number; lng: number }) => `${Number(lng.toFixed(6))},${Number(lat.toFixed(6))}`;
const stripLocation = (properties: Record<string, unknown>) => {
  const { location: _location, ...rest } = properties;
  return rest;
};
const stripBounds = (properties: Record<string, unknown>) => {
  const { bounds: _bounds, ...rest } = properties;
  return rest;
};
const dereference = (row: ObjectData) => ({ ...amapPointRecord.parse(stripLocation(row.properties)), ref: row.ref });
const id = (ref: ObjectRef, type: string, role: string | number) => ({ type, id: digest([ref.id, type, role]) });
const relation = (type: string, from: ObjectRef, to: ObjectRef) => ({ type, from, to });
const refKey = (ref: ObjectRef) => `${ref.type}:${ref.id}`;

async function readObjectsByKey(graph: Pick<Objects, 'read' | 'readBatch'>, refs: readonly ObjectRef[]) {
  const unique = [...new Map(refs.map(ref => [refKey(ref), ref])).values()];
  const byKey = new Map<string, ObjectData>();
  if (unique.length === 1) {
    const row = await graph.read(unique[0]!);
    byKey.set(refKey(row.ref), row);
  } else if (unique.length > 1) {
    for (const row of await graph.readBatch(unique)) byKey.set(refKey(row.ref), row);
  }
  return byKey;
}

async function resolveEndpoints(
  graph: Graph,
  values: readonly Endpoint[],
  client: AmapClient,
  signal: AbortSignal,
): Promise<ConfirmedPoint[]> {
  const placeRefs: ObjectRef[] = [];
  for (const value of values) {
    if ('place' in value) {
      if (value.place.type !== amapPointType && !graph.model.implements(value.place.type, 'Location'))
        throw new Conflict('Use a Location returned by an authorized observation');
      placeRefs.push(value.place);
    }
  }
  const byKey = await readObjectsByKey(graph, placeRefs);
  return Promise.all(values.map(async value => {
    if ('point' in value) {
      const coordinates = { lat: value.point.lat, lng: value.point.lng };
      return {
        point: {
          coordinates,
          coordinateSystem: 'gcj02',
          pointOrigin: 'caller_provided',
          evidence: 'pa_reported',
          name: value.name ?? coordsText(coordinates),
          ...(value.city ? { city: value.city } : {}),
          ...(value.address ? { address: value.address } : {}),
          ...(value.cityCode ? { cityCode: value.cityCode } : {}),
          ...(value.adcode ? { adcode: value.adcode } : {}),
        },
      };
    }
    const original = byKey.get(refKey(value.place)) ?? await graph.read(value.place);
    if (value.place.type === amapPointType) {
      const { id: _id, ...point } = amapPointRecord.parse(stripLocation(original.properties));
      return { original, point: { ...point, cityCode: value.cityCode ?? point.cityCode, adcode: value.adcode ?? point.adcode } };
    }
    const prop = (field: string) => {
      const mapped = graph.model.propertyName(value.place.type, 'Location', field);
      return mapped ? original.properties[mapped] : undefined;
    };
    const system = prop('coordinateSystem');
    if (system !== 'gcj02' && system !== 'wgs84')
      throw new Conflict('Amap observation requires Location endpoints with explicit gcj02 or wgs84 coordinates');
    const rawCoords = coordinatesSchema.parse(prop('coordinates'));
    const gcj = system === 'gcj02'
      ? rawCoords
      : await toAmapPoint(client, { latitude: rawCoords.lat, longitude: rawCoords.lng, coordinateSystem: 'wgs84' }, signal)
        .then(converted => ({ lat: converted.latitude, lng: converted.longitude }));
    const name = z.string().trim().min(1).max(250).parse(prop('name'));
    const city = z.string().trim().min(1).max(250).safeParse(prop('city')).data;
    const address = z.string().trim().min(1).max(250).safeParse(prop('address')).data;
    return {
      point: {
        name,
        coordinates: gcj,
        coordinateSystem: 'gcj02',
        ...(city ? { city } : {}),
        ...(address ? { address } : {}),
        ...(value.cityCode ? { cityCode: value.cityCode } : {}),
        ...(value.adcode ? { adcode: value.adcode } : {}),
        pointOrigin: 'caller_provided',
        evidence: 'pa_reported',
      },
    };
  }));
}

function pointCreateInput(ref: ObjectRef, point: Omit<Point, 'id'>): ObjectCreateInput {
  const parsed = amapPointRecord.parse({ id: ref.id, ...point });
  const location = { lat: parsed.coordinates.lat, lng: parsed.coordinates.lng, crs: 'GCJ-02' as const };
  return { ref, properties: { ...parsed, location } };
}

async function preparePoints(
  graph: Pick<Objects, 'read' | 'readBatch'>,
  observation: ObjectRef,
  entries: readonly { role: string | number; value: ConfirmedPoint }[],
) {
  const originals = entries.flatMap(entry => entry.value.original ? [entry.value.original.ref] : []);
  const byKey = await readObjectsByKey(graph, originals);
  const refs: ObjectRef[] = [];
  const creates: ObjectCreateInput[] = [];
  for (const { role, value } of entries) {
    if (value.original) {
      const current = byKey.get(refKey(value.original.ref)) ?? await graph.read(value.original.ref);
      if (current.revision !== value.original.revision) throw new Conflict('The selected Amap point changed before saving');
      refs.push(current.ref);
    } else {
      const ref = id(observation, amapPointType, role);
      creates.push(pointCreateInput(ref, value.point));
      refs.push(ref);
    }
  }
  return { refs, creates };
}

function edit(ctx: FunctionContext, type: string) {
  if (!ctx.edit || !ctx.operationId) throw new Conflict('Run the published Amap Action');
  return { stage: ctx.edit, ref: { type, id: digest([ctx.operationId, type]) } };
}
const receipt = (ref: ObjectRef, name: string, input: unknown, result: unknown) => ({
  id: ref.id, name, provider: 'Amap' as const, observedAt: new Date().toISOString(),
  inputDigest: digest(input), resultDigest: digest(result),
});
const busLines = z.object({ buslines: z.array(z.object({ name: z.string().trim().min(1).max(250) })) });
const routeFields = z.object({ distance: whole, duration: whole.optional(), cost: z.object({ duration: whole }).optional(),
  segments: z.array(z.object({ bus: z.unknown().optional() })).optional(),
});

export function amapObservationFunctions(source: AmapResolver): ReadonlyMap<string, FunctionHandler> {
  const handlers = new Map<string, FunctionHandler>([
    [types.route.fn, async (raw, ctx) => {
      const input = amapRouteInput.parse(raw), { stage, ref } = edit(ctx, types.route.type);
      const client = await source(ctx);
      const [origin, destination] = await resolveEndpoints(ctx.objects, [input.origin, input.destination], client, ctx.signal);
      const args = { origin: coordsText(origin!.point.coordinates), destination: coordsText(destination!.point.coordinates) };
      let rawOptions: unknown;
      if (input.mode === 'transit') {
        const city1 = origin!.point.cityCode, city2 = destination!.point.cityCode;
        if (!city1 || !city2) throw new Conflict('请提供公交起终点的高德城市代码（如上海 021），或选择已解析的地点。');
        const ad1 = origin!.point.adcode, ad2 = destination!.point.adcode;
        rawOptions = z.object({ route: z.object({ transits: z.array(z.unknown()) }) }).parse(
          await client.web('/v5/direction/transit/integrated', { ...args, city1, city2, show_fields: 'cost',
            ...(ad1 ? { ad1 } : {}), ...(ad2 ? { ad2 } : {}) }, ctx.signal, { prechecked: true })).route.transits;
      } else {
        const path = { walking: '/v5/direction/walking', driving: '/v5/direction/driving', bicycling: '/v5/direction/bicycling' } as const;
        rawOptions = z.object({ route: z.object({ paths: z.array(z.unknown()) }) }).parse(
          await client.web(path[input.mode], { ...args, show_fields: 'cost' }, ctx.signal, { prechecked: true })).route.paths;
      }
      const options = z.array(routeFields).max(100).parse(rawOptions).slice(0, 5).map(({ distance, duration, cost, segments }, index) => ({
        rank: index + 1, distanceMeters: distance, durationSeconds: z.number().parse(cost?.duration ?? duration),
        ...(segments ? { lines: [...new Set(segments.flatMap(segment =>
          busLines.safeParse(segment.bus).data?.buslines.map(line => line.name) ?? []))].slice(0, 20) } : {}),
      }));
      return stage(ref, async graph => {
        const { refs: [start, end], creates: pointCreates } = await preparePoints(graph, ref, [
          { role: 'origin', value: origin! },
          { role: 'destination', value: destination! },
        ]);
        const optionEntries = options.map(option => {
          const child = id(ref, amapRouteOptionType, option.rank);
          return { ref: child, properties: { id: child.id, name: `路线 ${option.rank}`, ...option } };
        });
        await graph.createBatch([
          { ref, properties: amapRouteRecord.parse({ ...receipt(ref, '高德路线', input, options), mode: input.mode }) },
          ...pointCreates,
          ...optionEntries,
        ]);
        await graph.linkBatch([
          relation(links.routeOrigin, ref, start!),
          relation(links.routeDestination, ref, end!),
          ...optionEntries.map(option => relation(links.routeOptions, ref, option.ref)),
        ]);
      });
    }],
    [types.distance.fn, async (raw, ctx) => {
      const input = amapDistanceInput.parse(raw), { stage, ref } = edit(ctx, types.distance.type);
      const client = await source(ctx);
      const points = await resolveEndpoints(ctx.objects, [...input.origins, input.destination], client, ctx.signal);
      const destination = points.pop()!;
      const reply = z.object({ results: z.array(z.object({ origin_id: whole, dest_id: whole, distance: whole,
        duration: whole.optional() })).max(10) }).parse(await client.web('/v3/distance', {
        origins: points.map(value => coordsText(value.point.coordinates)).join('|'), destination: coordsText(destination.point.coordinates),
        type: { straight: '0', driving: '1', walking: '3' }[input.mode],
      }, ctx.signal, { prechecked: true }));
      const legs = reply.results.sort((a, b) => a.origin_id - b.origin_id);
      if (legs.length !== points.length || legs.some((entry, index) => entry.origin_id !== index + 1 || entry.dest_id !== 1))
        throw new SourceReadFailure('高德距离结果与原始起终点不匹配。');
      return stage(ref, async graph => {
        const { refs: [destRef, ...originRefs], creates: pointCreates } = await preparePoints(graph, ref, [
          { role: 'destination', value: destination },
          ...legs.map(leg => ({ role: leg.origin_id, value: points[leg.origin_id - 1]! })),
        ]);
        const legEntries = legs.map((leg, index) => {
          const child = id(ref, amapDistanceLegType, leg.origin_id);
          return {
            ref: child,
            origin: originRefs[index]!,
            properties: {
              id: child.id, name: `起点 ${leg.origin_id}`, originIndex: leg.origin_id,
              distanceMeters: leg.distance, durationSeconds: input.mode === 'straight' ? null : leg.duration ?? null,
            },
          };
        });
        await graph.createBatch([
          { ref, properties: amapDistanceRecord.parse({ ...receipt(ref, '高德距离测量', input, legs), mode: input.mode }) },
          ...pointCreates,
          ...legEntries.map(({ ref: child, properties }) => ({ ref: child, properties })),
        ]);
        await graph.linkBatch([
          relation(links.distanceDestination, ref, destRef!),
          ...legEntries.flatMap(({ ref: child, origin }) => [
            relation(links.distanceLegs, ref, child),
            relation(links.legOrigin, child, origin),
          ]),
        ]);
      });
    }],
    [types.traffic.fn, async (raw, ctx) => {
      const input = amapTrafficInput.parse(raw), { stage, ref } = edit(ctx, types.traffic.type);
      const { southwest, northeast, level } = input, east = northeast.lng - southwest.lng, north = northeast.lat - southwest.lat;
      const diagonal = Math.hypot(north, east * Math.cos((southwest.lat + northeast.lat) * Math.PI / 360)) * 111_320;
      if (east <= 0 || north <= 0 || diagonal > 10_000) throw new Conflict('请提供对角线在 10 公里内、方向正确的路况区域。');
      const client = await source(ctx);
      const { trafficinfo: report } = z.object({ trafficinfo: z.object({
        evaluation: z.object({ status: z.coerce.string().pipe(z.enum(['0', '1', '2', '3'])) }),
        description: z.string().max(2000).optional(), roads: z.array(z.unknown()).max(3000).optional(),
      }) }).parse(await client.web('/v3/traffic/status/rectangle', {
        rectangle: coordsText(southwest) + ';' + coordsText(northeast), level: String(level), extensions: 'all',
      }, ctx.signal, { prechecked: true }));
      const status = { '0': 'unknown', '1': 'clear', '2': 'slow', '3': 'congested' }[report.evaluation.status];
      return stage(ref, async graph => {
        const area = id(ref, amapAreaType, 'area');
        const areaFields = amapTrafficAreaRecord.parse({
          id: area.id, name: '路况查询矩形',
          southwest: { lat: southwest.lat, lng: southwest.lng },
          northeast: { lat: northeast.lat, lng: northeast.lng },
          coordinateSystem: 'gcj02',
        });
        const bounds = {
          type: 'Polygon' as const,
          crs: 'GCJ-02' as const,
          coordinates: [[
            [southwest.lng, southwest.lat],
            [northeast.lng, southwest.lat],
            [northeast.lng, northeast.lat],
            [southwest.lng, northeast.lat],
            [southwest.lng, southwest.lat],
          ]],
        };
        await graph.createBatch([
          { ref, properties: amapTrafficRecord.parse({ ...receipt(ref, '高德区域路况', input, report),
            status, description: report.description ?? null, roadCount: report.roads?.length ?? 0 }) },
          { ref: area, properties: { ...areaFields, bounds } },
        ]);
        await graph.linkBatch([relation(links.trafficArea, ref, area)]);
      });
    }],
    [types.geocode.fn, async (raw, ctx) => {
      const input = amapGeocodeInput.parse(raw), { stage, ref } = edit(ctx, types.geocode.type);
      const client = await source(ctx);
      const { geocodes } = z.object({ geocodes: z.array(z.record(z.string(), z.unknown())).max(20) })
        .parse(await client.web('/v3/geocode/geo', { address: input.address, ...(input.city ? { city: input.city } : {}) }, ctx.signal, { prechecked: true }));
      const candidates = geocodes.map(row => ({ point: geocodeCandidate(row), cityCode: amapCityCode.safeParse(row.citycode).data }));
      const evidence = client.mocked ? 'provider_mock' as const : 'live_readonly' as const;
      return stage(ref, async graph => {
        const pointEntries = candidates.map(({ point: candidate, cityCode }, index) => {
          const pointRef = id(ref, amapPointType, index);
          const city = candidate.city ?? candidate.province ?? input.city;
          return pointCreateInput(pointRef, {
            name: candidate.address ?? input.address,
            coordinates: { lat: candidate.point.latitude, lng: candidate.point.longitude },
            coordinateSystem: 'gcj02',
            ...(city ? { city } : {}),
            ...(candidate.address ? { address: candidate.address } : {}),
            ...(cityCode ? { cityCode } : {}),
            ...(candidate.adcode ? { adcode: candidate.adcode } : {}),
            pointOrigin: 'amap_geocode',
            evidence,
          });
        });
        await graph.createBatch([
          { ref, properties: receipt(ref, '高德地址解析', input, candidates) },
          ...pointEntries,
        ]);
        await graph.linkBatch(pointEntries.map(entry => relation(links.geocodeCandidates, ref, entry.ref)));
      });
    }],
    [observeAmapDrivingFunction, async (raw, ctx) => {
      const input = amapDrivingInput.parse(raw), { stage, ref } = edit(ctx, amapDrivingEstimateType);
      const client = await source(ctx);
      const [origin, destination] = await resolveEndpoints(
        ctx.objects,
        [{ place: input.origin }, { place: input.destination }],
        client,
        ctx.signal,
      );
      const reply = z.object({ route: z.object({ paths: z.array(routeFields).min(1).max(100) }) }).parse(
        await client.web('/v5/direction/driving', {
          origin: coordsText(origin!.point.coordinates),
          destination: coordsText(destination!.point.coordinates),
          show_fields: 'cost',
        }, ctx.signal, { prechecked: true }),
      );
      const primary = reply.route.paths[0]!;
      const durationSeconds = z.number().int().positive().parse(primary.cost?.duration ?? primary.duration);
      const distanceMeters = primary.distance;
      const meta = receipt(ref, '高德驾车车程估算', input, { durationSeconds, distanceMeters });
      const expiresAt = new Date(Date.parse(meta.observedAt) + 5 * 60 * 1000).toISOString();
      const evidence = client.mocked ? 'provider_mock' as const : 'live_readonly' as const;
      return stage(ref, async graph => {
        const { refs: [start, end], creates: pointCreates } = await preparePoints(graph, ref, [
          { role: 'origin', value: origin! },
          { role: 'destination', value: destination! },
        ]);
        await graph.createBatch([
          { ref, properties: amapDrivingEstimateRecord.parse({
            ...meta, durationSeconds, distanceMeters, expiresAt, evidence,
          }) },
          ...pointCreates,
        ]);
        await graph.linkBatch([relation(links.drivingOrigin, ref, start!), relation(links.drivingDestination, ref, end!)]);
      });
    }],
    ['readAmapObservation', async (raw, ctx) => {
      const { observation } = amapObservationRef.parse(raw), graph = ctx.objects;
      const data = (await graph.read(observation)).properties;
      const one = async (ref: ObjectRef, name: string) => {
        const [row] = await graph.follow(ref, name);
        if (!row) throw new Conflict('原高德观察记录的关联对象不可用。');
        return row;
      };
      if (observation.type === types.route.type) {
        const [origin, destination, options] = await Promise.all([
          one(observation, 'origin'), one(observation, 'destination'), graph.follow(observation, 'options'),
        ]);
        return { observation, kind: 'route', data: amapRouteRecord.parse(data),
          origin: dereference(origin), destination: dereference(destination),
          options: options.map(row => amapRouteOptionRecord.parse(row.properties)).sort((a, b) => a.rank - b.rank) };
      }
      if (observation.type === types.distance.type) {
        const [destination, legRows] = await Promise.all([
          one(observation, 'destination'), graph.follow(observation, 'legs'),
        ]);
        const legs = (await Promise.all(legRows.map(async row => ({
          ...amapDistanceLegRecord.parse(row.properties), origin: dereference(await one(row.ref, 'origin')),
        })))).sort((a, b) => a.originIndex - b.originIndex);
        return { observation, kind: 'distance', data: amapDistanceRecord.parse(data),
          destination: dereference(destination), legs };
      }
      if (observation.type === types.traffic.type) return { observation, kind: 'traffic', data: amapTrafficRecord.parse(data),
        area: amapTrafficAreaRecord.parse(stripBounds((await one(observation, 'area')).properties)) };
      if (observation.type === types.geocode.type) return { observation, kind: 'geocode', data: amapGeocodeRecord.parse(data),
        candidates: (await graph.follow(observation, 'candidates')).map(dereference) };
      if (observation.type === amapDrivingEstimateType) return { observation, kind: 'driving', data: amapDrivingEstimateRecord.parse(data),
        origin: dereference(await one(observation, 'origin')), destination: dereference(await one(observation, 'destination')) };
      throw new Conflict('请引用原高德观察记录。');
    }],
  ]);
  return new Map([...handlers].map(([name, run]) => [name, async (raw, ctx) => {
    try { return await run(raw, ctx); }
    catch (error) {
      if (error instanceof z.ZodError) throw new SourceReadFailure('高德返回的数据格式不受支持。');
      throw error;
    }
  }]));
}
