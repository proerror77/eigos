import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { principal } from './fixture.js';

const key = 'synthetic-webservices-key';
const forecasts = [{
  date: '2026-11-15', dayweather: '晴', nightweather: '多云', daytemp: '17', nighttemp: '9',
}];

export async function testConnection(directory: string) {
  const keyFile = join(directory, 'key'), config = join(directory, 'connection.json');
  await writeFile(keyFile, key, { mode: 0o600 });
  await writeFile(config, JSON.stringify({
    owner: principal.owner, active: true, keyFile, expiresAt: new Date(Date.now() + 3600000).toISOString(),
    keySha256: createHash('sha256').update(key).digest('hex'),
  }), { mode: 0o600 });
  return config;
}
export type Recorded = { name: string; input: Record<string, unknown> };
export function fakeAmap(calls: Recorded[], state: {
  durationSeconds?: number; condition?: string; beforeRoute?: () => Promise<void>; remoteShape?: boolean;
  forecasts?: typeof forecasts; forecastCity?: string; forecastReportTime?: string;
} = {}): typeof fetch {
  return async (target, options) => {
    const url = new URL(String(target));
    assert.equal(url.origin, 'https://restapi.amap.com');
    assert.equal(options?.method, 'GET');
    assert.equal(options?.redirect, 'error');
    assert.equal(url.searchParams.get('key'), key);
    assert.equal(url.searchParams.get('output'), 'JSON');
    const query = Object.fromEntries(url.searchParams);
    delete query.key;
    calls.push({ name: url.pathname, input: query });

    if (url.pathname === '/v3/assistant/coordinate/convert') {
      return Response.json({ status: '1', locations: '121.499,31.205' });
    }
    if (url.pathname === '/v3/geocode/regeo') {
      return Response.json({
        status: '1',
        regeocode: {
          formatted_address: '上海市浦东新区示例路1号',
          addressComponent: { province: '上海市', city: [], district: '浦东新区', adcode: '310115' },
        },
      });
    }
    if (url.pathname === '/v3/geocode/geo') {
      if (state.remoteShape && query.address === '上海市长宁区虹桥路2550号') {
        return Response.json({
          status: '1',
          geocodes: [
            { location: '121.348165,31.193918', level: '门址', adcode: '310105', province: '上海市', city: '上海市', district: '长宁区', street: '虹桥路', number: '2550号' },
            { location: '121.355438,31.189464', level: '门牌号', adcode: '310105', province: '上海市', city: '上海市', district: '长宁区', street: '虹桥路', number: [] },
          ],
        });
      }
      if (query.address === '上海' || query.address === '上海市') {
        return Response.json({
          status: '1',
          geocodes: [{ location: '121.473701,31.230416', level: '市', adcode: '310000', province: '上海市', city: '上海市', district: [] }],
        });
      }
      if (query.address === '苏州' || query.address === '苏州市') {
        return Response.json({
          status: '1',
          geocodes: [{ location: '120.585315,31.298886', level: '市', adcode: '320500', province: '江苏省', city: '苏州市', district: [] }],
        });
      }
      const matches = query.address === '未知地点' ? ['未知', '市'] : ['兴趣点'];
      return Response.json({
        status: '1',
        geocodes: matches.map(level => ({
          location: '121.5,31.2', level, adcode: '310115', province: '上海市', city: '上海市', district: '浦东新区',
        })),
      });
    }
    if (url.pathname === '/v3/place/text') {
      return Response.json({
        status: '1',
        pois: [{
          id: 'B0EXAMPLE', name: '咖啡店', address: [], pname: '上海市', cityname: '上海市', adname: '浦东新区', adcode: '310115',
          photos: [{ url: 'private-data' }],
        }],
      });
    }
    if (url.pathname === '/v3/place/detail') {
      if (query.id === 'B0NOTFOUND') return Response.json({ status: '1', count: '0', pois: [] });
      return Response.json({
        status: '1',
        count: '1',
        pois: [{
          id: query.id, name: '咖啡店', address: [], pname: '上海市', cityname: '上海市', adname: '浦东新区', adcode: '310115',
          location: '121.5,31.2',
        }],
      });
    }
    if (url.pathname === '/v3/place/around') {
      return Response.json({
        status: '1',
        pois: [{
          id: 'B0EXAMPLE', name: '咖啡店', address: [], pname: '上海市', cityname: '上海市', adname: '浦东新区', adcode: '310115',
        }],
      });
    }
    if (url.pathname === '/v5/direction/walking') {
      await state.beforeRoute?.();
      return Response.json({
        status: '1',
        route: { paths: [{ distance: '900', cost: { duration: String(state.durationSeconds ?? 650) } }] },
      });
    }
    if (url.pathname === '/v5/direction/driving') {
      await state.beforeRoute?.();
      const duration = String(state.durationSeconds ?? 1500);
      return Response.json({
        status: '1',
        route: { paths: [state.remoteShape ? { distance: '3000', duration } : { distance: '3000', cost: { duration } }] },
      });
    }
    if (url.pathname === '/v3/weather/weatherInfo') {
      assert.match(query.city ?? '', /^\d{6}$/, 'Amap Web REST /v3/weather/weatherInfo expects a 6-digit adcode');
      if (query.extensions === 'base') {
        return Response.json({
          status: '1',
          lives: [{
            province: '上海市', city: '浦东新区', adcode: query.city, weather: state.condition ?? '小雨',
            temperature: '13', winddirection: '东', windpower: '3', humidity: '52', reporttime: new Date().toISOString(),
          }],
        });
      }
      assert.equal(query.extensions, 'all');
      return Response.json({
        status: '1',
        forecasts: [{
          province: state.forecastCity ? undefined : '上海',
          city: state.forecastCity ?? (query.city === '310115' ? '浦东新区' : '上海市'),
          adcode: query.city,
          ...(state.forecastReportTime ? { reporttime: state.forecastReportTime } : {}),
          casts: state.forecasts ?? forecasts,
        }],
      });
    }
    assert.fail(`Unexpected Amap Web REST path: ${url.pathname}`);
  };
}
