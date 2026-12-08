import { icon } from './icons.js';

const TILE_SIZE = 256;
const MAX_LAT = 85.05112878;

const BASEMAPS = [
  { id: 'amap-road', label: '高德标准', crs: 'gcj02', dark: false, layers: ['amap-road'], attribution: '© 高德地图 (GCJ-02)' },
  { id: 'amap-sat', label: '高德卫星', crs: 'gcj02', dark: true, layers: ['amap-sat', 'amap-label'], attribution: '© 高德卫星影像 (GCJ-02)' },
  { id: 'google-road', label: 'Google 地图', crs: 'gcj02', dark: false, layers: ['google-road'], attribution: '© Google Maps' },
  { id: 'google-sat', label: 'Google 卫星', crs: 'gcj02', dark: true, layers: ['google-sat'], attribution: '© Google Satellite' },
  { id: 'arcgis-dark', label: '暗色战术', crs: 'wgs84', dark: true, layers: ['arcgis-dark', 'arcgis-dark-ref'], attribution: '© Esri Dark Gray (WGS84)' },
  { id: 'grid-only', label: '仅网格', crs: 'raw', dark: false, layers: [], attribution: '本地经纬网格（离线）' },
];

// --- Pure-JS GCJ-02 <-> WGS84 Conversion for Accurate Basemap Alignment ---
const PI = Math.PI;
const SEMI_MAJOR = 6378245.0;
const EE = 0.00669342162296594323;

function outOfChina(lat, lon) {
  return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformLat(x, y) {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(y * PI) + 40.0 * Math.sin((y / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((160.0 * Math.sin((y / 12.0) * PI) + 320 * Math.sin((y * PI) / 30.0)) * 2.0) / 3.0;
  return ret;
}

function transformLon(x, y) {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(x * PI) + 40.0 * Math.sin((x / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((150.0 * Math.sin((x / 12.0) * PI) + 300.0 * Math.sin((x / 30.0) * PI)) * 2.0) / 3.0;
  return ret;
}

function deltaOffset(lat, lon) {
  let dLat = transformLat(lon - 105.0, lat - 35.0);
  let dLon = transformLon(lon - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((SEMI_MAJOR * (1 - EE)) / (magic * sqrtMagic)) * PI);
  dLon = (dLon * 180.0) / ((SEMI_MAJOR / sqrtMagic) * Math.cos(radLat) * PI);
  return { dLat, dLon };
}

function wgs84ToGcj02(lat, lon) {
  if (outOfChina(lat, lon)) return { lat, lon };
  const { dLat, dLon } = deltaOffset(lat, lon);
  return { lat: lat + dLat, lon: lon + dLon };
}

function gcj02ToWgs84(lat, lon) {
  if (outOfChina(lat, lon)) return { lat, lon };
  const { dLat, dLon } = deltaOffset(lat, lon);
  return { lat: lat - dLat, lon: lon - dLon };
}

function projectCoordForBasemap(lat, lon, sourceCrs, targetCrs) {
  if (targetCrs === 'raw') return { lat, lon };
  const src = String(sourceCrs ?? '').toLowerCase();
  const isWgs = src === 'wgs84' || src === 'epsg:4326';
  const isGcj = src === 'gcj02' || src === 'gcj-02' || src === 'amap' || (!isWgs && !outOfChina(lat, lon));
  if (targetCrs === 'gcj02') {
    return isWgs ? wgs84ToGcj02(lat, lon) : { lat, lon };
  }
  if (targetCrs === 'wgs84') {
    return isGcj ? gcj02ToWgs84(lat, lon) : { lat, lon };
  }
  return { lat, lon };
}

// --- Web Mercator (EPSG:3857) Math ---
function clampLat(lat) {
  return Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
}

function geoToWorld(lat, lon, zoom) {
  const scale = TILE_SIZE * Math.pow(2, zoom);
  const x = ((lon + 180) / 360) * scale;
  const rad = (clampLat(lat) * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * scale;
  return { x, y };
}

function worldToGeo(wx, wy, zoom) {
  const scale = TILE_SIZE * Math.pow(2, zoom);
  const lon = (wx / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * wy) / scale;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lat, lon };
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * PI) / 180;
  const dLon = ((lon2 - lon1) * PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * PI) / 180) * Math.cos((lat2 * PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function formatScaleDistance(meters) {
  if (meters >= 1000) return `${(meters / 1000).toFixed(meters >= 10000 ? 0 : 1)} km`;
  return `${Math.round(meters)} m`;
}

export function createMapStudio(host, { titleOf, onSelectPoint, onOpenGraph }) {
  host.replaceChildren();
  host.classList.add('wb-map-studio');

  const canvas = document.createElement('canvas');
  const tooltip = document.createElement('div');
  tooltip.className = 'wb-map-tooltip';
  tooltip.hidden = true;

  // Floating Basemap Switcher (Top-Left, Palantir Foundry Map style)
  const basemapBar = document.createElement('div');
  basemapBar.className = 'wb-map-basemaps';
  let activeBasemap = BASEMAPS[0];
  const basemapBtns = new Map();

  // Floating Layer Toggles + Attribution / Scale / Cursor Telemetry (Bottom-Left)
  const layerTray = document.createElement('div');
  layerTray.className = 'wb-map-layers';
  const layerState = { objects: true, routes: true, grid: false };

  const statusStrip = document.createElement('div');
  statusStrip.className = 'wb-map-status';
  const scaleBarEl = document.createElement('div');
  scaleBarEl.className = 'wb-map-scale';
  const scaleLineEl = document.createElement('span');
  scaleLineEl.className = 'wb-map-scale-line';
  const scaleTextEl = document.createElement('span');
  scaleTextEl.className = 'wb-map-scale-text wb-mono';
  scaleBarEl.append(scaleLineEl, scaleTextEl);
  const cursorEl = document.createElement('span');
  cursorEl.className = 'wb-map-cursor wb-mono';
  cursorEl.textContent = '31.2200°N, 121.4400°E';
  const attrEl = document.createElement('span');
  attrEl.className = 'wb-map-attr';
  attrEl.textContent = activeBasemap.attribution;
  const offlineBadge = document.createElement('span');
  offlineBadge.className = 'wb-map-offline';
  offlineBadge.hidden = true;
  offlineBadge.textContent = '底图离线 · 网格兜底';
  statusStrip.append(scaleBarEl, cursorEl, attrEl, offlineBadge);

  // Floating Zoom / Fit Controls (Top-Right)
  const controls = document.createElement('div');
  controls.className = 'wb-graph-controls';
  const zoomLabel = document.createElement('span');
  zoomLabel.className = 'wb-zoom-readout';
  zoomLabel.textContent = 'Z12';

  host.append(canvas, tooltip, basemapBar, layerTray, controls, statusStrip);

  // Camera state (center lat/lon in active basemap CRS + fractional Web Mercator zoom)
  const cam = { lat: 31.215, lon: 121.435, zoom: 11.8 };
  let points = [];
  let routes = [];
  let screenPoints = [];
  let hovered = null;
  let selectedId = null;
  let pulseUntil = 0;
  let animFrame = null;
  let tileFailCount = 0;
  let tileOkCount = 0;

  // Bounded client-side Image cache keyed by `${layer}/${z}/${x}/${y}`
  const tileCache = new Map();
  const MAX_CLIENT_TILES = 180;

  function requestTile(layer, z, x, y) {
    const key = `${layer}/${z}/${x}/${y}`;
    const existing = tileCache.get(key);
    if (existing) {
      tileCache.delete(key);
      tileCache.set(key, existing);
      return existing;
    }
    const entry = { status: 'loading', img: new Image() };
    entry.img.decoding = 'async';
    entry.img.onload = () => {
      entry.status = 'ready';
      tileOkCount++;
      offlineBadge.hidden = true;
      schedulePaint();
    };
    entry.img.onerror = () => {
      entry.status = 'error';
      tileFailCount++;
      if (tileOkCount === 0 && tileFailCount >= 4 && activeBasemap.layers.length > 0) {
        offlineBadge.hidden = false;
      }
      schedulePaint();
    };
    entry.img.src = `/workbench/tiles/${layer}/${z}/${x}/${y}`;
    if (tileCache.size >= MAX_CLIENT_TILES) {
      const oldest = tileCache.keys().next().value;
      if (oldest) tileCache.delete(oldest);
    }
    tileCache.set(key, entry);
    return entry;
  }

  for (const bm of BASEMAPS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wb-map-bm-btn' + (bm.id === activeBasemap.id ? ' active' : '');
    btn.textContent = bm.label;
    btn.onclick = () => {
      const prevCrs = activeBasemap.crs;
      activeBasemap = bm;
      // Preserve map center across GCJ-02 <-> WGS84 switch so the viewport doesn't jump
      if (prevCrs !== bm.crs && prevCrs !== 'raw' && bm.crs !== 'raw') {
        const shifted = projectCoordForBasemap(cam.lat, cam.lon, prevCrs, bm.crs);
        cam.lat = shifted.lat;
        cam.lon = shifted.lon;
      }
      tileFailCount = 0;
      offlineBadge.hidden = true;
      attrEl.textContent = bm.attribution;
      host.classList.toggle('is-dark-map', bm.dark);
      for (const [id, el] of basemapBtns) el.classList.toggle('active', id === bm.id);
      schedulePaint();
    };
    basemapBtns.set(bm.id, btn);
    basemapBar.append(btn);
  }

  const mkLayerToggle = (key, label, iconName) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wb-map-layer-btn' + (layerState[key] ? ' active' : '');
    btn.append(icon(iconName, 13), document.createTextNode(label));
    btn.onclick = () => {
      layerState[key] = !layerState[key];
      btn.classList.toggle('active', layerState[key]);
      schedulePaint();
    };
    return btn;
  };
  const routeLayerBtn = mkLayerToggle('routes', '关联航线 (0)', 'route');
  layerTray.append(
    mkLayerToggle('objects', '对象点位', 'map'),
    routeLayerBtn,
    mkLayerToggle('grid', '经纬网格', 'globe'),
  );

  const mkCtrl = (title, iconName, fn) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'wb-icon-btn';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.append(icon(iconName, 14));
    b.onclick = () => {
      fn();
      schedulePaint();
    };
    return b;
  };
  controls.append(
    mkCtrl('缩小', 'zoomOut', () => {
      cam.zoom = Math.max(3, cam.zoom - 0.8);
    }),
    zoomLabel,
    mkCtrl('放大', 'zoomIn', () => {
      cam.zoom = Math.min(18, cam.zoom + 0.8);
    }),
    mkCtrl('适配全部对象', 'fit', fitBounds),
  );

  function pointGeo(pt) {
    return projectCoordForBasemap(pt.latitude, pt.longitude, pt.coordinateSystem, activeBasemap.crs);
  }

  function fitBounds() {
    const allCoords = points.map(pointGeo);
    for (const r of routes) {
      allCoords.push(projectCoordForBasemap(r.from.lat, r.from.lon, r.from.crs, activeBasemap.crs));
      allCoords.push(projectCoordForBasemap(r.to.lat, r.to.lon, r.to.crs, activeBasemap.crs));
    }
    if (!allCoords.length) {
      cam.lat = 31.215;
      cam.lon = 121.435;
      cam.zoom = 11.5;
      return;
    }
    if (allCoords.length === 1) {
      cam.lat = allCoords[0].lat;
      cam.lon = allCoords[0].lon;
      cam.zoom = 14;
      return;
    }
    const minLat = Math.min(...allCoords.map((c) => c.lat));
    const maxLat = Math.max(...allCoords.map((c) => c.lat));
    const minLon = Math.min(...allCoords.map((c) => c.lon));
    const maxLon = Math.max(...allCoords.map((c) => c.lon));
    cam.lat = (minLat + maxLat) / 2;
    cam.lon = (minLon + maxLon) / 2;

    const width = Math.max(360, host.clientWidth || 760) - 160;
    const height = Math.max(320, host.clientHeight || 520) - 140;
    let bestZoom = 14;
    for (let z = 16; z >= 3; z -= 0.25) {
      const nw = geoToWorld(maxLat, minLon, z);
      const se = geoToWorld(minLat, maxLon, z);
      if (Math.abs(se.x - nw.x) <= width && Math.abs(se.y - nw.y) <= height) {
        bestZoom = z;
        break;
      }
    }
    cam.zoom = Math.max(3.5, Math.min(15.5, bestZoom));
  }

  function geoToScreen(lat, lon, width, height) {
    const c = geoToWorld(cam.lat, cam.lon, cam.zoom);
    const p = geoToWorld(lat, lon, cam.zoom);
    return { x: width / 2 + (p.x - c.x), y: height / 2 + (p.y - c.y) };
  }

  function screenToGeo(sx, sy, width, height) {
    const c = geoToWorld(cam.lat, cam.lon, cam.zoom);
    return worldToGeo(c.x + (sx - width / 2), c.y + (sy - height / 2), cam.zoom);
  }

  function drawGraticule(ctx, width, height, dark) {
    ctx.strokeStyle = dark ? 'rgba(255,255,255,0.12)' : 'rgba(17,18,20,0.09)';
    ctx.lineWidth = 1;
    ctx.font = '10.5px ui-monospace, Menlo, monospace';
    ctx.fillStyle = dark ? 'rgba(244,245,247,0.72)' : '#5a5f69';
    const steps = 5;
    for (let i = 1; i < steps; i++) {
      const gx = (i / steps) * width;
      const gy = (i / steps) * height;
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, height);
      ctx.moveTo(0, gy);
      ctx.lineTo(width, gy);
      ctx.stroke();
      const geoX = screenToGeo(gx, height / 2, width, height);
      const geoY = screenToGeo(width / 2, gy, width, height);
      ctx.fillText(`${geoX.lon.toFixed(3)}°E`, gx + 4, height - 38);
      ctx.fillText(`${geoY.lat.toFixed(3)}°N`, 8, gy - 4);
    }
  }

  function paint() {
    animFrame = null;
    const width = Math.max(320, host.clientWidth || 720);
    const height = Math.max(340, host.clientHeight || 520);
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

    const dark = activeBasemap.dark;
    ctx.fillStyle = dark ? '#14171d' : '#f4f4f0';
    ctx.fillRect(0, 0, width, height);

    zoomLabel.textContent = `Z${cam.zoom.toFixed(1)}`;

    // 1. Draw Web Mercator map tiles from same-origin Gateway tile proxy
    const tileZ = Math.max(1, Math.min(18, Math.round(cam.zoom)));
    const scaleFactor = Math.pow(2, cam.zoom - tileZ);
    const drawTileSize = TILE_SIZE * scaleFactor;
    const centerAtTileZ = geoToWorld(cam.lat, cam.lon, tileZ);
    const halfW = width / 2 / scaleFactor;
    const halfH = height / 2 / scaleFactor;
    const maxTile = (1 << tileZ) - 1;

    const minTX = Math.max(0, Math.floor((centerAtTileZ.x - halfW) / TILE_SIZE));
    const maxTX = Math.min(maxTile, Math.floor((centerAtTileZ.x + halfW) / TILE_SIZE));
    const minTY = Math.max(0, Math.floor((centerAtTileZ.y - halfH) / TILE_SIZE));
    const maxTY = Math.min(maxTile, Math.floor((centerAtTileZ.y + halfH) / TILE_SIZE));

    let drewAnyTile = false;
    if (activeBasemap.layers.length > 0) {
      for (const layerName of activeBasemap.layers) {
        for (let ty = minTY; ty <= maxTY; ty++) {
          for (let tx = minTX; tx <= maxTX; tx++) {
            const tile = requestTile(layerName, tileZ, tx, ty);
            const sx = width / 2 + (tx * TILE_SIZE - centerAtTileZ.x) * scaleFactor;
            const sy = height / 2 + (ty * TILE_SIZE - centerAtTileZ.y) * scaleFactor;
            if (tile.status === 'ready') {
              ctx.drawImage(tile.img, Math.floor(sx), Math.floor(sy), Math.ceil(drawTileSize) + 0.5, Math.ceil(drawTileSize) + 0.5);
              drewAnyTile = true;
            }
          }
        }
      }
    }

    // Subtle coordinate grid when user enabled grid layer OR when grid-only/offline fallback
    if (layerState.grid || activeBasemap.layers.length === 0 || !drewAnyTile) {
      drawGraticule(ctx, width, height, dark);
    }

    // Update live metric scale bar
    const pLeft = screenToGeo(width / 2 - 42, height / 2, width, height);
    const pRight = screenToGeo(width / 2 + 42, height / 2, width, height);
    scaleTextEl.textContent = formatScaleDistance(haversineMeters(pLeft.lat, pLeft.lon, pRight.lat, pRight.lon));

    const now = performance.now();
    const pulsing = now < pulseUntil;

    // 2. Draw Palantir Map Geospatial Link / Route Arcs Layer (route pills placed after marker labels so nothing overlaps)
    const pendingRouteLabels = [];
    if (layerState.routes && routes.length > 0) {
      for (let i = 0; i < routes.length; i++) {
        const route = routes[i];
        const fGeo = projectCoordForBasemap(route.from.lat, route.from.lon, route.from.crs, activeBasemap.crs);
        const tGeo = projectCoordForBasemap(route.to.lat, route.to.lon, route.to.crs, activeBasemap.crs);
        const a = geoToScreen(fGeo.lat, fGeo.lon, width, height);
        const b = geoToScreen(tGeo.lat, tGeo.lon, width, height);
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy);
        if (dist < 10) continue;
        const curveSign = i % 2 === 0 ? -1 : 1;
        const lift = Math.min(82, Math.max(24, dist * 0.22)) * curveSign;
        const cx = (a.x + b.x) / 2 - (dy / dist) * lift;
        const cy = (a.y + b.y) / 2 + (dx / dist) * lift;

        // Outer halo for contrast on busy road/satellite tiles
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.quadraticCurveTo(cx, cy, b.x, b.y);
        ctx.strokeStyle = dark ? 'rgba(17, 18, 20, 0.72)' : 'rgba(255, 255, 255, 0.88)';
        ctx.lineWidth = 5;
        ctx.stroke();

        // Cobalt directional arc
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.quadraticCurveTo(cx, cy, b.x, b.y);
        ctx.strokeStyle = pulsing ? '#108a52' : '#1b5cff';
        ctx.lineWidth = 2.4;
        ctx.setLineDash([7, 5]);
        ctx.lineDashOffset = -(now / 36);
        ctx.stroke();
        ctx.setLineDash([]);

        // Animated flow bead along route arc
        const t = ((now / (pulsing ? 1100 : 3200) + i * 0.31) % 1);
        const u = 1 - t;
        const px = u * u * a.x + 2 * u * t * cx + t * t * b.x;
        const py = u * u * a.y + 2 * u * t * cy + t * t * b.y;
        ctx.beginPath();
        ctx.arc(px, py, pulsing ? 4.5 : 3.4, 0, Math.PI * 2);
        ctx.fillStyle = pulsing ? '#108a52' : '#1b5cff';
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.5;
        ctx.stroke();

        if (route.label && dist > 86) {
          const mx = 0.25 * a.x + 0.5 * cx + 0.25 * b.x;
          const my = 0.25 * a.y + 0.5 * cy + 0.25 * b.y;
          pendingRouteLabels.push({ x: mx, y: my, label: route.label });
        }
        ctx.restore();
      }
    }

    // 3. Draw Object Markers, Clusters, Live Pulses & Collision-Free Labels
    const occupied = [];
    if (layerState.objects && points.length > 0) {
      screenPoints = points.map((point) => {
        const g = pointGeo(point);
        return { point, ...geoToScreen(g.lat, g.lon, width, height) };
      });

      const clusters = [];
      for (const item of screenPoints) {
        if (item.x < -30 || item.x > width + 30 || item.y < -30 || item.y > height + 30) continue;
        const found = clusters.find((c) => Math.hypot(c.x - item.x, c.y - item.y) < 12);
        if (found) found.items.push(item);
        else clusters.push({ x: item.x, y: item.y, items: [item] });
      }

      for (const cluster of clusters) {
        const isSelected = cluster.items.some((item) => selectedId === item.point.ref.id);
        const isHover = cluster.items.some((item) => hovered?.point?.ref?.id === item.point.ref.id);
        const isUnspecified = cluster.items.every((item) => item.point.coordinateSystem === 'provider_unspecified');
        const multi = cluster.items.length > 1;

        if (pulsing) {
          const phase = ((pulseUntil - now) % 900) / 900;
          const r = (multi ? 12 : 8) + (1 - phase) * 24;
          ctx.beginPath();
          ctx.arc(cluster.x, cluster.y, r, 0, Math.PI * 2);
          ctx.strokeStyle = `rgba(16, 138, 82, ${Math.max(0, phase * 0.78)})`;
          ctx.lineWidth = 2;
          ctx.stroke();
        }

        // Ground halo so markers pop crisply over detailed street labels
        ctx.beginPath();
        ctx.arc(cluster.x, cluster.y, multi ? 14 : isSelected || isHover ? 12 : 9.5, 0, Math.PI * 2);
        ctx.fillStyle = isSelected ? 'rgba(27, 92, 255, 0.25)' : isUnspecified ? 'rgba(184, 107, 0, 0.24)' : dark ? 'rgba(255,255,255,0.22)' : 'rgba(17,18,20,0.14)';
        ctx.fill();

        const radius = multi ? 10 : isSelected || isHover ? 6.8 : 5.8;
        ctx.beginPath();
        ctx.arc(cluster.x, cluster.y, radius, 0, Math.PI * 2);
        ctx.fillStyle = isSelected ? '#111214' : isHover ? '#108a52' : isUnspecified ? '#b86b00' : '#1b5cff';
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2.2;
        ctx.stroke();

        if (multi) {
          ctx.fillStyle = '#ffffff';
          ctx.font = '700 10.5px ui-monospace, Menlo, monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(String(cluster.items.length), cluster.x, cluster.y + 0.5);
          ctx.textAlign = 'left';
          ctx.textBaseline = 'alphabetic';
        }
      }

      // Collision-free marker label pills
      const hitsMarker = (box, self) =>
        clusters.some(
          (c) =>
            c !== self &&
            c.x >= box.x - 12 &&
            c.x <= box.x + box.w + 12 &&
            c.y >= box.y - 12 &&
            c.y <= box.y + box.h + 12,
        );
      const hitsLabel = (box) =>
        occupied.some(
          (o) => !(box.x + box.w + 5 < o.x || box.x > o.x + o.w + 5 || box.y + box.h + 4 < o.y || box.y > o.y + o.h + 4),
        );

      for (const cluster of clusters) {
        const isSelected = cluster.items.some((item) => selectedId === item.point.ref.id);
        const isHover = cluster.items.some((item) => hovered?.point?.ref?.id === item.point.ref.id);
        const lead = titleOf(cluster.items[0].point);
        const label = cluster.items.length > 1 ? `${lead} 等 ${cluster.items.length} 处` : lead;
        const offset = cluster.items.length > 1 ? 15 : 12;
        ctx.font = '600 11.5px -apple-system, BlinkMacSystemFont, sans-serif';
        const tw = ctx.measureText(label).width;
        const bw = tw + 14;
        const bh = 22;
        const candidates = [
          { x: cluster.x + offset, y: cluster.y - bh / 2, w: bw, h: bh },
          { x: cluster.x - bw - offset, y: cluster.y - bh / 2, w: bw, h: bh },
          { x: cluster.x - bw / 2, y: cluster.y - bh - offset, w: bw, h: bh },
          { x: cluster.x - bw / 2, y: cluster.y + offset, w: bw, h: bh },
        ];
        const chosen = candidates.find(
          (c) => c.x >= 8 && c.x + c.w <= width - 8 && c.y >= 46 && c.y + c.h <= height - 42 && !hitsLabel(c) && !hitsMarker(c, cluster),
        );
        const box = chosen ?? (isSelected || isHover ? candidates[0] : null);
        if (box) {
          occupied.push(box);
          ctx.fillStyle = isSelected ? '#111214' : dark ? 'rgba(17,18,20,0.9)' : 'rgba(255,255,255,0.96)';
          ctx.strokeStyle = isSelected ? '#1b5cff' : dark ? '#363b45' : '#c6c9c2';
          ctx.lineWidth = isSelected ? 1.5 : 1;
          ctx.beginPath();
          ctx.roundRect(box.x, box.y, box.w, box.h, 5);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = isSelected || dark ? '#ffffff' : '#111214';
          ctx.fillText(label, box.x + 7, box.y + 15);
        }
      }

      // Draw route pills only where they don't collide with marker pills or markers
      for (const rl of pendingRouteLabels) {
        ctx.font = '600 10.5px ui-monospace, Menlo, monospace';
        const tw = ctx.measureText(rl.label).width;
        const bw = tw + 12;
        const bh = 18;
        const box = { x: rl.x - bw / 2, y: rl.y - bh / 2, w: bw, h: bh };
        if (box.x < 8 || box.x + box.w > width - 8 || box.y < 46 || box.y + box.h > height - 42) continue;
        if (hitsLabel(box) || hitsMarker(box, null)) continue;
        occupied.push(box);
        ctx.fillStyle = dark ? 'rgba(17,18,20,0.9)' : 'rgba(255,255,255,0.95)';
        ctx.strokeStyle = '#1b5cff';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(box.x, box.y, box.w, box.h, 9);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = dark ? '#9fc0ff' : '#0e43c9';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(rl.label, rl.x, rl.y + 0.5);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
      }
    } else {
      screenPoints = [];
    }

    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (!reduced && (pulsing || (layerState.routes && routes.length > 0))) {
      animFrame = requestAnimationFrame(paint);
    }
  }

  function schedulePaint() {
    if (!animFrame) animFrame = requestAnimationFrame(paint);
  }

  // Pointer drag pan, wheel zoom around cursor, hover tooltip & click-to-inspect
  let dragging = false;
  let moved = false;
  let dragStart = null;

  host.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.wb-graph-controls, .wb-map-basemaps, .wb-map-layers, .wb-map-status')) return;
    dragging = true;
    moved = false;
    host.classList.add('is-dragging');
    const center = geoToWorld(cam.lat, cam.lon, cam.zoom);
    dragStart = { x: e.clientX, y: e.clientY, cx: center.x, cy: center.y };
    host.setPointerCapture(e.pointerId);
  });

  host.addEventListener('pointermove', (e) => {
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const geo = screenToGeo(mx, my, rect.width, rect.height);
    cursorEl.textContent = `${Math.abs(geo.lat).toFixed(4)}°${geo.lat >= 0 ? 'N' : 'S'}, ${Math.abs(geo.lon).toFixed(4)}°${geo.lon >= 0 ? 'E' : 'W'}`;

    if (dragging && dragStart) {
      const dx = e.clientX - dragStart.x;
      const dy = e.clientY - dragStart.y;
      if (Math.hypot(dx, dy) > 3) moved = true;
      const next = worldToGeo(dragStart.cx - dx, dragStart.cy - dy, cam.zoom);
      cam.lat = clampLat(next.lat);
      cam.lon = next.lon;
      schedulePaint();
      return;
    }

    const hit = screenPoints.find((p) => Math.hypot(mx - p.x, my - p.y) < 16) ?? null;
    if (hit !== hovered) {
      hovered = hit;
      schedulePaint();
    }
    if (hit) {
      tooltip.hidden = false;
      const crsTag = hit.point.coordinateSystem === 'provider_unspecified' ? '未声明坐标系·可能存在偏移' : hit.point.coordinateSystem;
      tooltip.textContent = `${titleOf(hit.point)} · ${hit.point.latitude.toFixed(5)}, ${hit.point.longitude.toFixed(5)} (${crsTag})`;
      tooltip.style.left = Math.min(rect.width - 280, Math.max(12, mx + 14)) + 'px';
      tooltip.style.top = Math.max(48, my - 34) + 'px';
    } else {
      tooltip.hidden = true;
    }
  });

  host.addEventListener('pointerup', (e) => {
    if (!dragging) return;
    dragging = false;
    host.classList.remove('is-dragging');
    if (moved) return;
    const rect = canvas.getBoundingClientRect();
    const hit = screenPoints.find((p) => Math.hypot(e.clientX - rect.left - p.x, e.clientY - rect.top - p.y) < 18);
    if (hit) {
      selectedId = hit.point.ref.id;
      schedulePaint();
      onSelectPoint?.(hit.point);
    }
  });

  host.addEventListener('dblclick', (e) => {
    if (e.target.closest('.wb-graph-controls, .wb-map-basemaps, .wb-map-layers')) return;
    const rect = canvas.getBoundingClientRect();
    const hit = screenPoints.find((p) => Math.hypot(e.clientX - rect.left - p.x, e.clientY - rect.top - p.y) < 18);
    if (hit) {
      onOpenGraph?.(hit.point);
    } else {
      cam.zoom = Math.min(18, cam.zoom + 1);
      schedulePaint();
    }
  });

  host.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const before = screenToGeo(mx, my, rect.width, rect.height);
      const step = e.deltaY < 0 ? 0.55 : -0.55;
      cam.zoom = Math.max(3, Math.min(18, cam.zoom + step));
      // Keep cursor anchor fixed during zoom
      const afterWorld = geoToWorld(before.lat, before.lon, cam.zoom);
      const nextCenter = worldToGeo(afterWorld.x - (mx - rect.width / 2), afterWorld.y - (my - rect.height / 2), cam.zoom);
      cam.lat = clampLat(nextCenter.lat);
      cam.lon = nextCenter.lon;
      schedulePaint();
    },
    { passive: false },
  );

  const resizeObserver = new ResizeObserver(() => schedulePaint());
  resizeObserver.observe(host);

  return {
    setData(nextPoints, nextRoutes = []) {
      points = nextPoints ?? [];
      routes = nextRoutes ?? [];
      routeLayerBtn.lastChild.textContent = `关联航线 (${routes.length})`;
      fitBounds();
      schedulePaint();
    },
    focusPoint(point) {
      if (!point) return;
      selectedId = point.ref.id;
      const g = pointGeo(point);
      cam.lat = g.lat;
      cam.lon = g.lon;
      cam.zoom = Math.max(cam.zoom, 13.8);
      schedulePaint();
    },
    pulse() {
      pulseUntil = performance.now() + 2600;
      schedulePaint();
    },
    dispose() {
      if (animFrame) cancelAnimationFrame(animFrame);
      resizeObserver.disconnect();
    },
  };
}
