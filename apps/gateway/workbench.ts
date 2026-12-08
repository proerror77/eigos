import express from 'express';
import {createRequire} from 'node:module';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Config} from '../../packages/core/config.js';
import type {VerifyToken} from './auth.js';
import {mountOntologyWorkbench} from './ontology-workbench.js';

const faviconSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28"><rect width="28" height="28" rx="7" fill="#111214"/><path d="M18.4 9.1c-.4-2.1-2.2-3.4-4.5-3.4-2.5 0-4.3 1.4-4.3 3.5 0 2.3 2 3.3 4.6 4.4 2.7 1.1 4.6 2.2 4.6 4.6 0 2.4-2 4.1-4.8 4.1-2.6 0-4.5-1.4-4.9-3.6" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/></svg>';

type TileLayerKey =
  | 'amap-road'
  | 'amap-sat'
  | 'amap-label'
  | 'google-road'
  | 'google-sat'
  | 'arcgis-dark'
  | 'arcgis-dark-ref';

const TILE_UPSTREAMS: Record<TileLayerKey, (z: number, x: number, y: number) => string> = {
  'amap-road': (z, x, y) =>
    `https://webrd0${((x + y) & 3) + 1}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=2&style=8&x=${x}&y=${y}&z=${z}`,
  'amap-sat': (z, x, y) =>
    `https://webst0${((x + y) & 3) + 1}.is.autonavi.com/appmaptile?style=6&x=${x}&y=${y}&z=${z}`,
  'amap-label': (z, x, y) =>
    `https://webst0${((x + y) & 3) + 1}.is.autonavi.com/appmaptile?style=8&x=${x}&y=${y}&z=${z}`,
  'google-road': (z, x, y) =>
    `https://mt${(x + y) & 3}.google.com/vt/lyrs=m&hl=zh-CN&gl=CN&scale=2&x=${x}&y=${y}&z=${z}`,
  'google-sat': (z, x, y) =>
    `https://mt${(x + y) & 3}.google.com/vt/lyrs=y&hl=zh-CN&gl=CN&scale=2&x=${x}&y=${y}&z=${z}`,
  'arcgis-dark': (z, x, y) =>
    `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/${z}/${y}/${x}`,
  'arcgis-dark-ref': (z, x, y) =>
    `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/${z}/${y}/${x}`,
};

const ALLOWED_TILE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp']);
const TILE_CACHE_MAX = 320;
const TILE_CACHE_TTL_MS = 3600_000;
const TILE_INFLIGHT_MAX = 64;
const DIGITS_ONLY = /^\d+$/;

interface CachedTile {
  body: Buffer;
  contentType: string;
  expiresAt: number;
}

function mountTileProxy(app: express.Express) {
  const cache = new Map<string, CachedTile>();
  const inFlight = new Map<string, Promise<CachedTile | null>>();

  app.get('/workbench/tiles/:layer/:z/:x/:y', async (req, res) => {
    const layer = req.params.layer as TileLayerKey;
    const buildUrl = Object.hasOwn(TILE_UPSTREAMS, layer) ? TILE_UPSTREAMS[layer] : undefined;
    const rawZ = req.params.z;
    const rawX = req.params.x;
    const rawY = req.params.y;
    const z = DIGITS_ONLY.test(rawZ) ? Number(rawZ) : NaN;
    const x = DIGITS_ONLY.test(rawX) ? Number(rawX) : NaN;
    const y = DIGITS_ONLY.test(rawY) ? Number(rawY) : NaN;
    const maxIndex = Number.isInteger(z) && z >= 1 && z <= 18 ? (1 << z) - 1 : -1;

    if (
      !buildUrl ||
      !Number.isInteger(z) ||
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      z < 1 ||
      z > 18 ||
      x < 0 ||
      y < 0 ||
      x > maxIndex ||
      y > maxIndex
    ) {
      res.status(400).json({ error: 'Invalid map tile coordinates or layer' });
      return;
    }

    const cacheKey = `${layer}/${z}/${x}/${y}`;
    const now = Date.now();
    const cached = cache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      // Refresh LRU ordering
      cache.delete(cacheKey);
      cache.set(cacheKey, cached);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.type(cached.contentType).send(cached.body);
      return;
    }

    let pending = inFlight.get(cacheKey);
    if (!pending) {
      if (inFlight.size >= TILE_INFLIGHT_MAX) {
        res.status(503).end();
        return;
      }
      pending = (async (): Promise<CachedTile | null> => {
        try {
          const upstream = await fetch(buildUrl(z, x, y), {
            headers: {
              'User-Agent': 'EIGOS-Foundry-Workbench/1.0',
              Accept: 'image/png,image/jpeg,image/webp,*/*;q=0.5',
            },
            redirect: 'error',
            signal: AbortSignal.timeout(5000),
          });
          if (!upstream.ok) return null;
          const rawType = (upstream.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
          if (!ALLOWED_TILE_MIME.has(rawType)) return null;
          const body = Buffer.from(await upstream.arrayBuffer());
          if (!body.length || body.length > 512 * 1024) return null;
          const entry: CachedTile = { body, contentType: rawType, expiresAt: Date.now() + TILE_CACHE_TTL_MS };
          if (cache.size >= TILE_CACHE_MAX) {
            const oldest = cache.keys().next().value;
            if (oldest) cache.delete(oldest);
          }
          cache.set(cacheKey, entry);
          return entry;
        } catch {
          return null;
        } finally {
          inFlight.delete(cacheKey);
        }
      })();
      inFlight.set(cacheKey, pending);
    }

    const tile = await pending;
    if (!tile) {
      res.status(502).end();
      return;
    }
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.type(tile.contentType).send(tile.body);
  });
}

export function mountWorkbench(app: express.Express, config: Config, verify: VerifyToken) {
  app.get('/favicon.ico', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.type('image/svg+xml').send(faviconSvg);
  });
  const directory = fileURLToPath(new URL('../workbench/', import.meta.url));
  const three = join(dirname(createRequire(import.meta.url).resolve('three')), '..');
  mountOntologyWorkbench(app, config, verify, 'Eigos', {
    brand: 'EIGOS', geolocation: true, stylesheet:'/workbench/solution.css',
    pages: [{id:'schedule',label:'排程'},{id:'map',label:'地图'},{id:'geometry',label:'三维模型'}],
    imports: {three:'/workbench/vendor/three/build/three.module.js','three/addons/':'/workbench/vendor/three/examples/jsm/'},
    mountAssets(app) {
      mountTileProxy(app);
      app.use('/workbench/vendor/three', express.static(three, {dotfiles:'deny',index:false}));
      app.use('/workbench', express.static(directory, {dotfiles:'deny',index:false}));
    },
  });
}
