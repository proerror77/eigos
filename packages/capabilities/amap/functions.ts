import { currentPersonalPlaceVersion } from '../personal-places.js';
import { personalPlaceVersionRecord } from '../../ontology/personal-places.js';
import { z } from 'zod';
import { Conflict, SourceReadFailure } from '../../core/identity.js';
import { locationPlace, type locationSelection, type locationUse } from '../../ontology/location.js';
import {
  adcode, gcjPoint, geocodeResult, mapAddress, mapPlaceResult, mapPoint, mapRouteInput, mapRouteResult,
  mapSearch, nearbyPersonalPlace, nearbySearch, placeDetailInput, placeDetailResult, reverseGeocodeResult, ridePickupResult, weatherInput, weatherResult,
} from '../../ontology/maps.js';
import { Clarification, unresolvedMapPlace } from '../../runtime/clarification.js';
import type { FunctionContext, FunctionHandler } from '../../runtime/functions.js';
import { locationForService } from '../location.js';
import { type AmapClient, type AmapResolver } from './client.js';

const source = z.object({ status: z.literal('1').optional() }).passthrough();
const text = z.string().trim().min(1).max(250);
const fetchTime = () => ({ provider: 'Amap' as const, fetchedAt: new Date().toISOString() });
const asText = (value: unknown) => {
  const result = text.safeParse(value);
  return result.success ? result.data : undefined;
};
const normalizedName = (name: string) => name.normalize('NFKC').replace(/[\s\p{P}]/gu, '').toLowerCase();
const areaName = (name: string) => normalizedName(name).replace(/[市区县省]$/, '');
const preciseLevels = new Set(['道路交叉路口', '兴趣点', '门牌号', '单元号', '公交地铁站点', '门址', '住宅区', '大厦', '建筑物']);
const administrativeArea = (value: Record<string, unknown>) => {
  const code = adcode.safeParse(value.adcode);
  return {
    province: asText(value.province) ?? asText(value.pname) ?? asText(value.provice),
    city: asText(value.city) ?? asText(value.cityname),
    district: asText(value.district) ?? asText(value.adname),
    adcode: code.success ? code.data : undefined,
  };
};
const decimal = z.union([z.number(), z.string().regex(/^-?\d+(?:\.\d+)?$/).transform(Number)]);
const routePath = z.object({
  distance: decimal,
  duration: decimal.optional(),
  cost: z.object({ duration: decimal.optional() }).optional(),
});
const providerPoint = z.string().regex(/^-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$/);
function parsePoint(value: unknown) {
  const [longitude, latitude] = providerPoint.parse(value).split(',').map(Number);
  return gcjPoint.parse({ latitude, longitude, coordinateSystem: 'gcj02' });
}
export const pointText = ({ longitude, latitude }: Pick<z.infer<typeof gcjPoint>, 'latitude' | 'longitude'>) =>
  `${Number(longitude.toFixed(6))},${Number(latitude.toFixed(6))}`;
function reportTime(value: unknown) {
  if (value === undefined || value === null) return;
  if (Array.isArray(value) && value.length === 0) return;
  if (typeof value === 'string' && value.trim() === '') return;
  const result = z.iso.datetime({ offset: true }).safeParse(value);
  if (result.success) return result.data;
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value))
    throw new SourceReadFailure('高德返回的数据格式不受支持。');
  return z.iso.datetime({ offset: true }).parse(value.replace(' ', 'T') + '+08:00');
}

function handler(run: FunctionHandler): FunctionHandler {
  return async (input, context) => {
    try { return await run(input, context); }
    catch (error) {
      if (error instanceof z.ZodError) throw new SourceReadFailure('高德返回的数据格式不受支持。');
      throw error;
    }
  };
}

type Point = z.infer<typeof mapPoint>;
type Address = z.infer<typeof mapAddress>;
type Selection = z.infer<typeof locationSelection>;
type NamedSelection = Exclude<Selection, { source: 'current' }>;
type PositionInput = Point | { locationRequestId: string } | { location?: Selection };
const geocodeRow = z.record(z.string(), z.unknown());

export async function toAmapPoint(client: AmapClient, point: Point, signal: AbortSignal, prechecked = false) {
  if (point.coordinateSystem === 'gcj02') return gcjPoint.parse(point);
  const response = await client.web('/v3/assistant/coordinate/convert', {
    coordsys: 'gps', locations: pointText(point),
  }, signal, prechecked ? { prechecked: true } : undefined);
  return parsePoint(response.locations);
}

function reverseGeocodedAddress(raw: unknown) {
  const result = source.parse(raw);
  const regeo = result.regeocode ? source.parse(result.regeocode) : result;
  const region = regeo.addressComponent ? source.parse(regeo.addressComponent) : regeo;
  const area = administrativeArea(region);
  if (!area.city && !area.district && !area.province && !area.adcode) throw new Conflict('高德未返回该坐标的行政区。');
  return { ...fetchTime(), ...area, address: asText(regeo.formatted_address) };
}

async function geocodeRows(client: AmapClient, input: Address, signal: AbortSignal, prechecked = false) {
  const payload = await client.web('/v3/geocode/geo', {
    address: input.address, ...(input.city ? { city: input.city } : {}),
  }, signal, prechecked ? { prechecked: true } : undefined);
  return z.array(geocodeRow).max(20).parse(payload.geocodes);
}

export function geocodeCandidate(record: z.infer<typeof geocodeRow>) {
  return {
    ...administrativeArea(record), level: asText(record.level), address: asText(record.formatted_address),
    point: parsePoint(record.location),
  };
}

async function uniquePlace(client: AmapClient, input: Address, signal: AbortSignal, needsPoint: boolean, prechecked = false) {
  const rows = await geocodeRows(client, input, signal, prechecked);
  const query = normalizedName(input.address);
  const exact = rows.filter(row => {
    const full = asText(row.formatted_address), street = asText(row.street), number = asText(row.number);
    return (full && normalizedName(full) === query) ||
      (street && number && query.endsWith(normalizedName(street + number)));
  });
  const [first, ...other] = (exact.length ? exact : rows).map(geocodeCandidate);
  const precise = first?.level && normalizedName(first.level);
  const actualCity = first?.city ?? first?.province;
  const wrongCity = input.city && /\p{Script=Han}/u.test(input.city) && actualCity && areaName(actualCity) !== areaName(input.city);
  if (!first || other.length || wrongCity || (needsPoint && (!precise || !preciseLevels.has(precise))))
    throw new Clarification(unresolvedMapPlace);
  return first;
}

async function fallbackNamedPoint(address: Address, context: FunctionContext,
  use: z.infer<typeof locationUse>, source: NamedSelection['source'], error: Clarification) {
  if (!context.execution || context.execution.task.input.scheduledAction || context.objects.model.scenario) throw error;
  const name = address.city && !normalizedName(address.address).startsWith(areaName(address.city))
    ? `${address.city} ${address.address}` : address.address;
  const place = locationPlace.safeParse(name);
  if (!place.success) throw new Conflict('高德未能确认地点，请先搜索简称并核对地点详情。');
  const { position } = await locationForService(context, { location: { source, place: place.data } }, use, 'gcj02');
  return gcjPoint.parse({
    latitude: position.latitude, longitude: position.longitude, coordinateSystem: position.coordinateSystem,
  });
}

async function namedPoint(client: AmapClient, address: Address, context: FunctionContext,
  use: z.infer<typeof locationUse>, source: NamedSelection['source'], prechecked = false) {
  try {
    return (await uniquePlace(client, address, context.signal, true, prechecked)).point;
  } catch (error) {
    if (!(error instanceof Clarification)) throw error;
    return fallbackNamedPoint(address, context, use, source, error);
  }
}

async function pointFor(client: AmapClient, input: PositionInput, context: FunctionContext, use: z.infer<typeof locationUse>) {
  if ('latitude' in input) return toAmapPoint(client, input, context.signal);
  if ('location' in input && input.location && input.location.source !== 'current') {
    return namedPoint(client, { address: input.location.place }, context, use, input.location.source);
  }
  const located = await locationForService(context, input, use, 'gcj02',
    (point, signal) => toAmapPoint(client, point, signal));
  const { position } = located;
  return gcjPoint.parse({ latitude: position.latitude, longitude: position.longitude, coordinateSystem: position.coordinateSystem });
}

function mapPlace(record: unknown) {
  const item = z.record(z.string(), z.unknown()).parse(record);
  return {
    id: item.id, name: item.name, address: asText(item.address), ...administrativeArea(item),
    ...(asText(item.location) ? { point: parsePoint(item.location) } : {}),
  };
}

async function districtAt(client: AmapClient, point: z.infer<typeof gcjPoint>, signal: AbortSignal) {
  const result = await client.web('/v3/geocode/regeo', { location: pointText(point), extensions: 'base' }, signal);
  return z.object({ regeocode: z.object({ addressComponent: z.object({ adcode }) }) }).parse(result).regeocode.addressComponent.adcode;
}

async function weather(client: AmapClient, input: z.infer<typeof weatherInput>, ctx: FunctionContext) {
  const signal = ctx.signal;
  const explicit = 'city' in input ? input.city : undefined;
  let district: string | undefined = 'adcode' in input ? input.adcode : undefined;
  let prechecked = true;
  if (explicit) {
    const parsedCode = adcode.safeParse(explicit);
    if (parsedCode.success) {
      district = parsedCode.data;
    } else {
      prechecked = false;
      district = (await uniquePlace(client, { address: explicit }, signal, false, true)).adcode;
      if (!district) throw new Clarification('高德未确认该地区，请提供更完整的城市或区县名。');
    }
  }
  if (!district) {
    prechecked = false;
    if ('location' in input && input.location && input.location.source !== 'current') {
      const place = await uniquePlace(client, { address: input.location.place }, signal, false, true);
      district = place.adcode ?? await districtAt(client, place.point, signal);
    } else {
      district = await districtAt(client, await pointFor(client, input as PositionInput, ctx, 'weather'), signal);
    }
  }
  if (input.mode === 'current') {
    const payload = await client.web('/v3/weather/weatherInfo', { city: district, extensions: 'base' },
      signal, prechecked ? { prechecked: true } : undefined);
    const [report] = z.array(z.record(z.string(), z.unknown())).length(1).parse(payload.lives);
    const area = administrativeArea(report!);
    if (area.adcode !== district) throw new Conflict('高德返回了其他地区的天气。');
    const reportedAt = reportTime(report!.reporttime);
    if (!reportedAt) throw new Conflict('高德实况天气未提供发布时间。');
    const ageMs = Date.now() - Date.parse(reportedAt);
    if (ageMs < -300000 || ageMs > 7200000) throw new Conflict('高德实况天气已过期或发布时间异常。');
    return weatherResult.parse({ ...fetchTime(), ...area, kind: 'current', reportedAt,
      condition: report!.weather, temperatureC: decimal.parse(report!.temperature),
      windDirection: asText(report!.winddirection), windForce: asText(report!.windpower),
      humidityPct: asText(report!.humidity) || typeof report!.humidity === 'number' ? decimal.parse(report!.humidity) : undefined,
    });
  }
  const payload = await client.web('/v3/weather/weatherInfo', { city: district, extensions: 'all' },
    signal, prechecked ? { prechecked: true } : undefined);
  const forecastRows = z.array(z.record(z.string(), z.unknown())).max(1).parse(payload.forecasts);
  const location = forecastRows[0] ? source.parse(forecastRows[0]) : undefined;
  const values = location ? z.array(z.record(z.string(), z.unknown())).max(4).parse(location.casts) : [];
  if (!location || values.length === 0) {
    if (explicit) throw new Clarification('高德预报未确认该城市，请提供完整城市名或区县编码。');
    throw new Conflict('高德未返回该地区的天气预报。');
  }
  const area = administrativeArea(location);
  if (area.adcode && area.adcode !== district)
    throw new Conflict('高德返回了其他地区的预报。');
  if (!area.adcode && !area.city) throw new Conflict('高德预报缺少可识别地区。');
  const days = values.map(day => ({
    date: day.date, daytime: day.dayweather, nighttime: day.nightweather,
    daytimeTemperatureC: decimal.parse(day.daytemp), nighttimeTemperatureC: decimal.parse(day.nighttemp),
  }));
  if (new Set(days.map(day => day.date)).size !== days.length) throw new Conflict('高德预报包含重复日期。');
  return weatherResult.parse({ ...fetchTime(), ...area, kind: 'forecast',
    reportedAt: reportTime(location.reporttime), days });
}

async function nearbyPlaces(client: AmapClient, point: z.infer<typeof gcjPoint>,
  input: { query: string; radiusMeters?: number }, signal: AbortSignal, prechecked = false) {
  const result = await client.web('/v3/place/around', {
    keywords: input.query, location: pointText(point), radius: String(input.radiusMeters ?? 1000), offset: '20', page: '1',
  }, signal, prechecked ? { prechecked: true } : undefined);
  const places = z.array(z.unknown()).max(100).parse(result.pois).slice(0, 20).map(mapPlace);
  return mapPlaceResult.parse({ ...fetchTime(), places });
}

export function amapFunctions(resolve: AmapResolver, publicReads = resolve): ReadonlyMap<string, FunctionHandler> {
  const handlers = new Map<string, FunctionHandler>([
    ['resolveRidePickup', async (_raw, ctx) => {
      const client = await resolve(ctx);
      const { position, inputCoordinateSystem, expiresAt } = await locationForService(ctx, {}, 'ride_pickup', 'gcj02',
        (point, signal) => toAmapPoint(client, point, signal));
      const point = gcjPoint.parse({ latitude: position.latitude, longitude: position.longitude,
        coordinateSystem: position.coordinateSystem });
      const location = reverseGeocodedAddress(await client.web('/v3/geocode/regeo', {
        location: pointText(point), extensions: 'base',
      }, ctx.signal));
      if (!location.address || Date.parse(expiresAt) <= Date.now())
        throw new Clarification('无法确认本次定位的上车地址，请提供上车点名称或地址。');
      return ridePickupResult.parse({
        ...location, inputCoordinateSystem, coordinateSystem: point.coordinateSystem,
        conversion: inputCoordinateSystem === 'wgs84' ? 'converted_by_amap' : 'already_gcj02',
      });
    }],
    ['geocodeAddress', async (raw, ctx) => {
      const items = await geocodeRows(await resolve(ctx), mapAddress.parse(raw), ctx.signal, true);
      return geocodeResult.parse({ ...fetchTime(), candidates: items.map(geocodeCandidate) });
    }],
    ['reverseGeocode', async (raw, ctx) => {
      const client = await resolve(ctx), input = mapPoint.parse(raw);
      const point = await toAmapPoint(client, input, ctx.signal, true);
      return reverseGeocodeResult.parse(reverseGeocodedAddress(await client.web('/v3/geocode/regeo', {
        location: pointText(point), extensions: 'base',
      }, ctx.signal, input.coordinateSystem === 'gcj02' ? { prechecked: true } : undefined)));
    }],
    ['searchMapPlaces', async (raw, ctx) => {
      const client = await publicReads(ctx), { query: keywords, city } = mapSearch.parse(raw);
      const result = await client.web('/v3/place/text', {
        keywords, ...(city ? { city } : {}), offset: '20', page: '1',
      }, ctx.signal, { prechecked: true });
      const places = z.array(z.unknown()).max(100).parse(result.pois).slice(0, 20).map(mapPlace);
      return mapPlaceResult.parse({ ...fetchTime(), places });
    }],
    ['readMapPlace', async (raw, ctx) => {
      const client = await publicReads(ctx), args = placeDetailInput.parse(raw);
      const result = await client.web('/v3/place/detail', { id: args.id }, ctx.signal, { prechecked: true });
      const pois = z.array(z.unknown()).max(10).parse(result.pois);
      if (pois.length === 0) throw new Conflict('高德未找到该地点。');
      const place = mapPlace(pois[0]);
      if (place.id !== args.id) throw new Conflict('高德返回了不同的地点。');
      return placeDetailResult.parse({ ...fetchTime(), place });
    }],
    ['searchNearbyPlaces', async (raw, ctx) => {
      const client = await publicReads(ctx), input = nearbySearch.parse(raw);
      const directGcj = 'latitude' in input && input.coordinateSystem === 'gcj02';
      const point = await pointFor(client, input, ctx, 'nearby_search');
      return nearbyPlaces(client, point, input, ctx.signal, directGcj);
    }],
    ['searchNearbyPersonalPlace', async (raw, ctx) => {
      const input = nearbyPersonalPlace.parse(raw);
      const { address, city } = personalPlaceVersionRecord.parse((await currentPersonalPlaceVersion(ctx.objects, input.place)).properties);
      const client = await resolve(ctx);
      const point = await namedPoint(client, { address, city }, ctx, 'nearby_search', 'specified', true);
      return nearbyPlaces(client, point, input, ctx.signal);
    }],
    ['estimateMapRoute', async (raw, ctx) => {
      const client = await resolve(ctx), input = mapRouteInput.parse(raw);
      const end = (value: Address | PositionInput) => 'address' in value
        ? namedPoint(client, value, ctx, 'map_route', 'specified')
        : pointFor(client, value, ctx, 'map_route');
      const explicitEnd = (value: Address | PositionInput | undefined): value is Address | Point =>
        value !== undefined && ('address' in value || 'latitude' in value);
      let origin: z.infer<typeof gcjPoint>;
      let destination: z.infer<typeof gcjPoint>;
      let precheckedRoute = false;
      if (explicitEnd(input.origin)) {
        // Both endpoints are caller-supplied coordinates or addresses: geocode/convert in parallel without touching PA concurrently.
        const resolveDirect = (value: Address | Point) => 'address' in value
          ? uniquePlace(client, value, ctx.signal, true, true).then(item => item.point)
          : toAmapPoint(client, value, ctx.signal, true);
        precheckedRoute = 'latitude' in input.origin && input.origin.coordinateSystem === 'gcj02'
          && 'latitude' in input.destination && input.destination.coordinateSystem === 'gcj02';
        const [originAttempt, destinationAttempt] = await Promise.allSettled([
          resolveDirect(input.origin), resolveDirect(input.destination),
        ]);
        const finish = async (attempt: PromiseSettledResult<z.infer<typeof gcjPoint>>, value: Address | Point) => {
          if (attempt.status === 'fulfilled') return attempt.value;
          if (attempt.reason instanceof Clarification && 'address' in value)
            return fallbackNamedPoint(value, ctx, 'map_route', 'specified', attempt.reason);
          throw attempt.reason;
        };
        origin = await finish(originAttempt, input.origin);
        destination = await finish(destinationAttempt, input.destination);
      } else {
        // Resolve a missing or PA-sourced origin before doing an external destination read.
        origin = await end(input.origin ?? {});
        destination = await end(input.destination);
      }
      const result = await client.web(
        input.mode === 'walking' ? '/v5/direction/walking' : '/v5/direction/driving',
        { origin: pointText(origin), destination: pointText(destination), show_fields: 'cost' },
        ctx.signal,
        precheckedRoute ? { prechecked: true } : undefined,
      );
      const { paths } = z.object({ paths: z.array(routePath).min(1).max(50) }).parse(result.route);
      return mapRouteResult.parse({
        ...fetchTime(), mode: input.mode,
        routes: paths.slice(0, 5).map(path => ({
          distanceMeters: Math.round(path.distance),
          durationSeconds: Math.round(z.number().parse(path.cost?.duration ?? path.duration)),
        })),
      });
    }],
    ['readWeather', async (raw, ctx) => weather(await publicReads(ctx), weatherInput.parse(raw), ctx)],
  ]);
  return new Map([...handlers].map(([name, run]) => [name, handler(run)]));
}
