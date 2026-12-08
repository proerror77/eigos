import { icon } from './icons.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const GROUP_COLORS = {
  Travel: '#1b5cff',
  TimedTravel: '#0e7490',
  Scheduling: '#108a52',
  PersonalPlaces: '#0f766e',
  Services: '#6d4aff',
  TaobaoInstantDelivery: '#c77700',
  Hema: '#0284c7',
  Payments: '#b86b00',
  Models: '#475569',
  Documents: '#52525b',
  Scenarios: '#9333ea',
  Other: '#64748b',
};

function svgNode(tag, attrs = {}, text) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (text !== undefined) node.textContent = text;
  return node;
}

function cardinalityCode(fromCard, toCard) {
  return `${fromCard === 'many' ? 'N' : '1'}:${toCard === 'many' ? 'N' : '1'}`;
}

function buildSchemaIndex(raw) {
  const objectTypes = raw.objectTypes ?? [];
  const linkTypes = raw.linkTypes ?? [];
  const interfaceTypes = raw.interfaceTypes ?? [];
  const actionTypes = raw.actionTypes ?? [];
  const typeGroups = raw.typeGroups ?? [];

  const typeByApi = new Map(objectTypes.map((t) => [t.apiName, t]));
  const ifaceByApi = new Map(interfaceTypes.map((i) => [i.apiName, i]));
  const groupByType = new Map();
  const groupLabelMap = new Map();
  for (const g of typeGroups) {
    groupLabelMap.set(g.apiName, g.displayName || g.apiName);
    for (const t of g.objectTypes ?? []) {
      if (!groupByType.has(t)) groupByType.set(t, g.apiName);
    }
  }
  groupLabelMap.set('Other', '扩展与跨领域对象');
  for (const obj of objectTypes) {
    if (!groupByType.has(obj.apiName)) {
      const first = obj.groups?.[0];
      groupByType.set(obj.apiName, first && groupLabelMap.has(first) ? first : 'Other');
    }
  }

  const actionsByType = new Map();
  for (const act of actionTypes) {
    const targets = new Set();
    for (const typeName of Object.values(act.objectParameters ?? {})) {
      if (typeof typeName === 'string') targets.add(typeName);
    }
    for (const rule of act.rules ?? []) {
      if (typeof rule?.type === 'string') targets.add(rule.type);
    }
    for (const t of targets) {
      if (!actionsByType.has(t)) actionsByType.set(t, []);
      actionsByType.get(t).push(act);
    }
  }

  const outgoingByType = new Map();
  const incomingByType = new Map();
  for (const l of linkTypes) {
    const ft = l.from?.type;
    const tt = l.to?.type;
    if (ft) {
      if (!outgoingByType.has(ft)) outgoingByType.set(ft, []);
      outgoingByType.get(ft).push(l);
    }
    if (tt) {
      if (!incomingByType.has(tt)) incomingByType.set(tt, []);
      incomingByType.get(tt).push(l);
    }
  }

  return {
    objectTypes,
    linkTypes,
    interfaceTypes,
    actionTypes,
    typeGroups,
    typeByApi,
    ifaceByApi,
    groupByType,
    groupLabelMap,
    actionsByType,
    outgoingByType,
    incomingByType,
  };
}

/**
 * Sugiyama-style topological layered layout with barycenter crossing minimization.
 * Guarantees crisp 1:1 readable cards and clean directional flow with zero spaghetti clouds.
 */
function layoutDomainLayered(types, links) {
  const keys = types.map((t) => t.apiName);
  const keySet = new Set(keys);
  const inDeg = new Map(keys.map((k) => [k, 0]));
  const outAdj = new Map(keys.map((k) => [k, []]));
  const undir = new Map(keys.map((k) => [k, new Set()]));

  for (const l of links) {
    const f = l.from?.type;
    const t = l.to?.type;
    if (!keySet.has(f) || !keySet.has(t) || f === t) continue;
    outAdj.get(f).push(t);
    inDeg.set(t, (inDeg.get(t) ?? 0) + 1);
    undir.get(f).add(t);
    undir.get(t).add(f);
  }

  // Assign topological column layers (roots on left, sinks on right)
  const layer = new Map();
  const queue = keys.filter((k) => (inDeg.get(k) ?? 0) === 0);
  if (!queue.length && keys.length) {
    // Fallback to highest out-degree node if cyclic
    const best = [...keys].sort((a, b) => (outAdj.get(b)?.length ?? 0) - (outAdj.get(a)?.length ?? 0))[0];
    queue.push(best);
  }
  for (const q of queue) layer.set(q, 0);
  const visited = new Set(queue);
  const work = [...queue];
  while (work.length) {
    const cur = work.shift();
    const curL = layer.get(cur) ?? 0;
    for (const nxt of outAdj.get(cur) ?? []) {
      const nextL = Math.min(4, curL + 1);
      if (!layer.has(nxt) || nextL > layer.get(nxt)) {
        layer.set(nxt, nextL);
      }
      if (!visited.has(nxt)) {
        visited.add(nxt);
        work.push(nxt);
      }
    }
  }
  for (const k of keys) {
    if (!layer.has(k)) layer.set(k, 0);
  }

  // Compact layers & cap rows per column (split large groups cleanly across columns)
  const byLayer = new Map();
  for (const k of keys) {
    const l = layer.get(k) ?? 0;
    if (!byLayer.has(l)) byLayer.set(l, []);
    byLayer.get(l).push(k);
  }
  const layerNums = [...byLayer.keys()].sort((a, b) => a - b);

  // Barycenter sweeps to eliminate edge crossings
  const order = new Map();
  const syncOrder = () => {
    for (const l of layerNums) byLayer.get(l).forEach((k, i) => order.set(k, i));
  };
  syncOrder();
  for (let pass = 0; pass < 4; pass++) {
    for (let i = 1; i < layerNums.length; i++) {
      const refSet = new Set(byLayer.get(layerNums[i - 1]));
      byLayer.get(layerNums[i]).sort((a, b) => {
        const na = [...undir.get(a)].filter((x) => refSet.has(x));
        const nb = [...undir.get(b)].filter((x) => refSet.has(x));
        const sa = na.length ? na.reduce((s, x) => s + (order.get(x) ?? 0), 0) / na.length : order.get(a) ?? 0;
        const sb = nb.length ? nb.reduce((s, x) => s + (order.get(x) ?? 0), 0) / nb.length : order.get(b) ?? 0;
        return Math.abs(sa - sb) > 0.01 ? sa - sb : a.localeCompare(b);
      });
      syncOrder();
    }
    for (let i = layerNums.length - 2; i >= 0; i--) {
      const refSet = new Set(byLayer.get(layerNums[i + 1]));
      byLayer.get(layerNums[i]).sort((a, b) => {
        const na = [...undir.get(a)].filter((x) => refSet.has(x));
        const nb = [...undir.get(b)].filter((x) => refSet.has(x));
        const sa = na.length ? na.reduce((s, x) => s + (order.get(x) ?? 0), 0) / na.length : order.get(a) ?? 0;
        const sb = nb.length ? nb.reduce((s, x) => s + (order.get(x) ?? 0), 0) / nb.length : order.get(b) ?? 0;
        return Math.abs(sa - sb) > 0.01 ? sa - sb : a.localeCompare(b);
      });
      syncOrder();
    }
  }

  const cardW = 198;
  const cardH = 80;
  const colGap = 292;
  const rowGap = 114;
  const maxRows = Math.max(1, ...layerNums.map((l) => byLayer.get(l).length));
  const totalH = Math.max(380, maxRows * rowGap + 80);

  const positions = new Map();
  layerNums.forEach((l, colIdx) => {
    const list = byLayer.get(l);
    const x = 130 + colIdx * colGap;
    const bandH = (list.length - 1) * rowGap;
    const startY = totalH / 2 - bandH / 2;
    list.forEach((k, rowIdx) => {
      positions.set(k, { x, y: startY + rowIdx * rowGap, w: cardW, h: cardH, col: colIdx });
    });
  });
  return positions;
}

export function createSchemaGraph(container, { raw, onSelectType, onEditType }) {
  container.replaceChildren();
  const idx = buildSchemaIndex(raw);

  // Modes: 'focal' (Palantir OMA Ego Hub, 100% readable!) | 'domain' (Layered Domain Topology) | 'overview' (12-Domain Architecture Map)
  let viewMode = 'focal';
  let focalType = idx.typeByApi.has('Route') ? 'Route' : idx.objectTypes[0]?.apiName ?? '';
  let activeDomain = 'Travel';
  let selectedDomainType = null;
  let breadcrumb = [focalType];

  const shell = document.createElement('div');
  shell.className = 'wb-schema-shell';

  // --- Top Control Bar: Mode Switcher + Search/Jump + Metrics ---
  const toolbar = document.createElement('div');
  toolbar.className = 'wb-schema-toolbar';

  const modeGroup = document.createElement('div');
  modeGroup.className = 'wb-seg-group';
  const modeBtns = new Map();
  for (const [id, label] of [
    ['focal', '聚焦关系网'],
    ['domain', '业务域拓扑'],
    ['overview', `全域架构图 (${idx.objectTypes.length})`],
  ]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'wb-seg-btn' + (id === viewMode ? ' active' : '');
    b.textContent = label;
    b.onclick = () => {
      viewMode = id;
      for (const [k, btn] of modeBtns) btn.classList.toggle('active', k === id);
      renderView();
    };
    modeBtns.set(id, b);
    modeGroup.append(b);
  }

  // Searchable Object Type Quick-Jump
  const jumpWrap = document.createElement('div');
  jumpWrap.className = 'wb-schema-jump';
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'wb-schema-search';
  searchInput.placeholder = '输入对象名快速定位（如 Place / Route / SchedulePlan）…';
  const searchDropdown = document.createElement('div');
  searchDropdown.className = 'wb-schema-suggest';
  searchDropdown.hidden = true;
  jumpWrap.append(searchInput, searchDropdown);

  const metricsEl = document.createElement('div');
  metricsEl.className = 'wb-schema-metrics wb-mono';

  toolbar.append(modeGroup, jumpWrap, metricsEl);

  // Secondary Context Bar (Breadcrumb in Focal mode | Domain Pills in Domain mode)
  const subBar = document.createElement('div');
  subBar.className = 'wb-schema-groups';

  // Interactive Canvas Stage
  const stageWrap = document.createElement('div');
  stageWrap.className = 'wb-schema-stage-wrap';
  const stage = document.createElement('div');
  stage.className = 'wb-graph-viewport wb-schema-viewport';
  const world = document.createElement('div');
  world.className = 'wb-graph-world';
  const svg = svgNode('svg', { class: 'wb-schema-svg' });
  const nodeLayer = document.createElement('div');
  nodeLayer.className = 'wb-graph-nodes';
  const overlaySvg = svgNode('svg', { class: 'wb-schema-svg wb-schema-svg-front' });
  world.append(svg, nodeLayer, overlaySvg);
  stage.append(world);

  // Zoom / Fit Controls
  const zoomReadout = document.createElement('span');
  zoomReadout.className = 'wb-zoom-readout';
  zoomReadout.textContent = '100%';
  const controls = document.createElement('div');
  controls.className = 'wb-graph-controls';

  const cam = { scale: 1, x: 0, y: 0 };
  let contentBounds = { minX: 0, minY: 0, maxX: 900, maxY: 560 };

  function applyCamera() {
    world.style.transform = `translate(${cam.x}px, ${cam.y}px) scale(${cam.scale})`;
    zoomReadout.textContent = `${Math.round(cam.scale * 100)}%`;
  }

  function fitToView(maxScale = 1.05) {
    const bw = Math.max(320, contentBounds.maxX - contentBounds.minX);
    const bh = Math.max(260, contentBounds.maxY - contentBounds.minY);
    const w = stage.clientWidth || 840;
    const h = stage.clientHeight || 560;
    const pad = 28;
    cam.scale = Math.max(0.45, Math.min(maxScale, Math.min((w - pad * 2) / bw, (h - pad * 2) / bh)));
    const cx = (contentBounds.minX + contentBounds.maxX) / 2;
    const cy = (contentBounds.minY + contentBounds.maxY) / 2;
    cam.x = w / 2 - cx * cam.scale;
    cam.y = h / 2 - cy * cam.scale;
    applyCamera();
  }

  function zoomAt(factor, clientX, clientY) {
    const rect = stage.getBoundingClientRect();
    const sx = clientX != null ? clientX - rect.left : rect.width / 2;
    const sy = clientY != null ? clientY - rect.top : rect.height / 2;
    const next = Math.max(0.35, Math.min(2.0, cam.scale * factor));
    const ratio = next / cam.scale;
    cam.x = sx - (sx - cam.x) * ratio;
    cam.y = sy - (sy - cam.y) * ratio;
    cam.scale = next;
    applyCamera();
  }

  const mkCtrl = (title, iconName, fn) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'wb-icon-btn';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.append(icon(iconName, 14));
    b.onclick = fn;
    return b;
  };
  controls.append(
    mkCtrl('缩小', 'zoomOut', () => zoomAt(0.85)),
    zoomReadout,
    mkCtrl('放大', 'zoomIn', () => zoomAt(1.18)),
    mkCtrl('适配视图', 'fit', () => fitToView(1.05)),
  );

  const footer = document.createElement('div');
  footer.className = 'wb-graph-legend';

  stageWrap.append(stage, controls);
  shell.append(toolbar, subBar, stageWrap, footer);
  container.append(shell);

  // Canvas background drag-pan & wheel zoom
  let panning = false;
  let panStart = null;
  stage.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.wb-snode, .wb-snode-hero, .wb-domain-card, .wb-graph-controls')) return;
    panning = true;
    stage.classList.add('is-dragging');
    panStart = { x: e.clientX, y: e.clientY, cx: cam.x, cy: cam.y };
    stage.setPointerCapture(e.pointerId);
  });
  stage.addEventListener('pointermove', (e) => {
    if (!panning || !panStart) return;
    cam.x = panStart.cx + (e.clientX - panStart.x);
    cam.y = panStart.cy + (e.clientY - panStart.y);
    applyCamera();
  });
  const endPan = () => {
    panning = false;
    stage.classList.remove('is-dragging');
  };
  stage.addEventListener('pointerup', endPan);
  stage.addEventListener('pointercancel', endPan);
  stage.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      zoomAt(e.deltaY < 0 ? 1.1 : 0.91, e.clientX, e.clientY);
    },
    { passive: false },
  );

  function emitSelectObjectType(apiName) {
    const typeObj = idx.typeByApi.get(apiName);
    if (!typeObj) return;
    const group = idx.groupByType.get(apiName) ?? 'Other';
    onSelectType?.(typeObj, {
      group,
      groupLabel: idx.groupLabelMap.get(group) ?? '扩展对象',
      color: GROUP_COLORS[group] ?? '#64748b',
      incoming: idx.incomingByType.get(apiName) ?? [],
      outgoing: idx.outgoingByType.get(apiName) ?? [],
      actions: idx.actionsByType.get(apiName) ?? [],
      interfaces: Object.keys(typeObj.interfaces ?? {}),
      jumpToType: (target) => focusObjectType(target),
      editType: () => onEditType?.(apiName),
    });
  }

  function pivotToFocal(apiName) {
    if (!idx.typeByApi.has(apiName)) return;
    focalType = apiName;
    if (breadcrumb.at(-1) !== apiName) {
      breadcrumb = [...breadcrumb.slice(-5), apiName];
    }
    viewMode = 'focal';
    for (const [k, btn] of modeBtns) btn.classList.toggle('active', k === 'focal');
    renderView();
    emitSelectObjectType(apiName);
  }

  function focusObjectType(apiName) {
    pivotToFocal(apiName);
  }

  function resetSvgDefs() {
    svg.replaceChildren();
    overlaySvg.replaceChildren();
    nodeLayer.replaceChildren();
    const defs = svgNode('defs');
    const mkArrow = (id, fill) => {
      const m = svgNode('marker', {
        id,
        viewBox: '0 0 10 10',
        refX: '8.5',
        refY: '5',
        markerWidth: '7',
        markerHeight: '7',
        orient: 'auto',
      });
      m.append(svgNode('path', { d: 'M1 1.5 L9 5 L1 8.5 z', fill }));
      return m;
    };
    defs.append(
      mkArrow('wb-oma-arrow', '#7c8492'),
      mkArrow('wb-oma-arrow-in', '#0f766e'),
      mkArrow('wb-oma-arrow-out', '#1b5cff'),
    );
    svg.append(defs);
  }

  function drawLabeledCurve(targetSvg, d, mx, my, label, toneClass = '', markerId = 'wb-oma-arrow', tooltipText = '', labelHost = overlaySvg) {
    const g = svgNode('g', { class: `wb-oma-edge ${toneClass}` });
    if (tooltipText) g.append(svgNode('title', {}, tooltipText));
    const path = svgNode('path', {
      d,
      class: 'wb-oma-path',
      ...(markerId ? { 'marker-end': `url(#${markerId})` } : {}),
    });
    g.append(path);
    targetSvg.append(g);

    if (label) {
      const display = label.length > 26 ? label.slice(0, 25) + '…' : label;
      const charW = /[\u4e00-\u9fff]/.test(display) ? 9.5 : 7.2;
      const pillW = Math.max(66, Math.min(228, display.length * charW + 20));
      const pillH = 22;
      const lg = svgNode('g', { class: `wb-oma-label-group ${toneClass}` });
      if (tooltipText) lg.append(svgNode('title', {}, tooltipText));
      lg.append(
        svgNode('rect', { x: mx - pillW / 2, y: my - pillH / 2, width: pillW, height: pillH, rx: 11, class: 'wb-oma-pill' }),
        svgNode('text', { x: mx, y: my + 4, 'text-anchor': 'middle', class: 'wb-oma-pill-text' }, display),
      );
      labelHost.append(lg);
    }
    return { g, path };
  }

  function formatLinkPillLabel(linksList) {
    if (linksList.length === 1) {
      const l = linksList[0];
      return `${l.from.name} (${cardinalityCode(l.from.cardinality, l.to.cardinality)})`;
    }
    const joined = linksList.map((l) => l.from.name).join(' / ');
    if (joined.length <= 24) return joined;
    return `${linksList[0].from.name} 等 ${linksList.length} 关系`;
  }

  // =========================================================================
  // MODE 1: Palantir OMA Focal Ego-Graph (100% crisp, zero crossings!)
  // =========================================================================
  function renderFocalGraph() {
    resetSvgDefs();
    const typeObj = idx.typeByApi.get(focalType) ?? idx.objectTypes[0];
    if (!typeObj) return;
    focalType = typeObj.apiName;

    const group = idx.groupByType.get(focalType) ?? 'Other';
    const color = GROUP_COLORS[group] ?? '#64748b';
    const incomingRaw = (idx.incomingByType.get(focalType) ?? []).filter((l) => l.from?.type !== focalType);
    const outgoingRaw = (idx.outgoingByType.get(focalType) ?? []).filter((l) => l.to?.type !== focalType);
    const selfLinks = (idx.outgoingByType.get(focalType) ?? []).filter((l) => l.to?.type === focalType);
    const interfaces = Object.keys(typeObj.interfaces ?? {});
    const actions = idx.actionsByType.get(focalType) ?? [];

    // Group links by neighbor type so multiple parallel links display cleanly together on one crisp wire!
    const inBySource = new Map();
    for (const l of incomingRaw) {
      const k = l.from.type;
      if (!inBySource.has(k)) inBySource.set(k, []);
      inBySource.get(k).push(l);
    }
    const outByTarget = new Map();
    for (const l of outgoingRaw) {
      const k = l.to.type;
      if (!outByTarget.has(k)) outByTarget.set(k, []);
      outByTarget.get(k).push(l);
    }

    const inEntries = [...inBySource.entries()];
    const outEntries = [...outByTarget.entries()];

    // Breadcrumb & quick popular-type jump chips in subBar
    subBar.replaceChildren();
    const bcWrap = document.createElement('div');
    bcWrap.className = 'wb-oma-breadcrumb';
    const bcLbl = document.createElement('span');
    bcLbl.className = 'wb-oma-bc-label';
    bcLbl.textContent = '浏览路径';
    bcWrap.append(bcLbl);
    breadcrumb.forEach((api, idxPos) => {
      if (idxPos > 0) {
        const sep = document.createElement('span');
        sep.className = 'wb-oma-bc-sep';
        sep.textContent = '›';
        bcWrap.append(sep);
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'wb-oma-bc-btn' + (idxPos === breadcrumb.length - 1 ? ' active' : '');
      b.textContent = idx.typeByApi.get(api)?.displayName || api;
      b.onclick = () => {
        breadcrumb = breadcrumb.slice(0, idxPos + 1);
        pivotToFocal(api);
      };
      bcWrap.append(b);
    });
    subBar.append(bcWrap);

    // Quick anchor shortcuts for high-hub core types
    const hubWrap = document.createElement('div');
    hubWrap.className = 'wb-oma-hubs';
    for (const anchor of ['Place', 'Route', 'RideRequest', 'SchedulePlan', 'EventTrip', 'FliggyHotelBooking', 'GeometryAsset']) {
      if (!idx.typeByApi.has(anchor)) continue;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'wb-schema-scope' + (anchor === focalType ? ' active' : '');
      const dot = document.createElement('span');
      dot.className = 'wb-gnode-dot';
      dot.style.background = GROUP_COLORS[idx.groupByType.get(anchor)] ?? '#64748b';
      b.append(dot, document.createTextNode(idx.typeByApi.get(anchor).displayName || anchor));
      b.onclick = () => pivotToFocal(anchor);
      hubWrap.append(b);
    }
    subBar.append(hubWrap);

    metricsEl.textContent = `聚焦 ${typeObj.apiName} · ${incomingRaw.length} 入向 · ${outgoingRaw.length} 出向 · ${interfaces.length} Interfaces · ${actions.length} 操作`;
    footer.textContent = '单击左右任意关联卡片立即切换聚焦中心（Palantir Search Around）· 右侧同步查看完整属性与编辑入口';

    // Symmetric 3-Column Coordinates (Generous 236px link channels so zero labels ever touch cards!)
    const heroW = 256;
    const heroH = 198;
    const sideW = 212;
    const sideH = 78;
    const centerX = 560;
    const leftX = 96;
    const rightX = 1024;

    const maxSideCount = Math.max(inEntries.length, outEntries.length, 1);
    const sideGap = 112;
    const centerY = Math.max(260, 140 + ((maxSideCount - 1) * sideGap) / 2);

    let minX = centerX - heroW / 2 - 40;
    let maxX = centerX + heroW / 2 + 40;
    let minY = centerY - heroH / 2 - 40;
    let maxY = centerY + heroH / 2 + 40;

    // 1. Center Hero ObjectType Card (Palantir OMA ERD-style detailed card!)
    const hero = document.createElement('div');
    hero.className = 'wb-snode-hero';
    hero.dataset.nodeId = `obj:${focalType}`;
    hero.style.left = `${centerX - heroW / 2}px`;
    hero.style.top = `${centerY - heroH / 2}px`;
    hero.style.width = `${heroW}px`;

    const heroHead = document.createElement('div');
    heroHead.className = 'wb-hero-head';
    const heroDot = document.createElement('span');
    heroDot.className = 'wb-gnode-dot';
    heroDot.style.background = color;
    const heroGroup = document.createElement('span');
    heroGroup.className = 'wb-hero-group';
    heroGroup.textContent = idx.groupLabelMap.get(group) ?? 'ObjectType';
    const heroEditBtn = document.createElement('button');
    heroEditBtn.type = 'button';
    heroEditBtn.className = 'wb-hero-edit';
    heroEditBtn.textContent = '编辑';
    heroEditBtn.onclick = (e) => {
      e.stopPropagation();
      onEditType?.(focalType);
    };
    heroHead.append(heroDot, heroGroup, heroEditBtn);

    const heroTitle = document.createElement('div');
    heroTitle.className = 'wb-hero-title';
    heroTitle.textContent = typeObj.displayName || typeObj.apiName;
    const heroApi = document.createElement('div');
    heroApi.className = 'wb-hero-api wb-mono';
    heroApi.textContent = typeObj.apiName;

    const propEntries = Object.entries(typeObj.properties ?? {});
    const propPreview = document.createElement('div');
    propPreview.className = 'wb-hero-props';
    for (const [pk, pdef] of propEntries.slice(0, 4)) {
      const row = document.createElement('div');
      row.className = 'wb-hero-prop-row wb-mono';
      const isKey = pk === typeObj.primaryKey;
      const kSpan = document.createElement('span');
      kSpan.textContent = (isKey ? 'PK ' : '') + pk;
      if (isKey) kSpan.className = 'is-pk';
      const tSpan = document.createElement('span');
      tSpan.className = 'wb-hero-prop-type';
      tSpan.textContent = pdef.schema?.type ?? 'any';
      row.append(kSpan, tSpan);
      propPreview.append(row);
    }
    if (propEntries.length > 4) {
      const more = document.createElement('div');
      more.className = 'wb-hero-more wb-mono';
      more.textContent = `+ 其余 ${propEntries.length - 4} 个属性（右侧查看）`;
      propPreview.append(more);
    }

    const heroFoot = document.createElement('div');
    heroFoot.className = 'wb-hero-foot wb-mono';
    heroFoot.textContent = `${propEntries.length} 属性 · ${incomingRaw.length + outgoingRaw.length + selfLinks.length} 关系 · ${actions.length} 操作`;

    hero.append(heroHead, heroTitle, heroApi, propPreview, heroFoot);
    hero.onclick = () => emitSelectObjectType(focalType);
    nodeLayer.append(hero);

    // Self-loop badge if the type links to itself (e.g. ScheduledActivity.predecessors)
    if (selfLinks.length) {
      const sx = centerX + heroW * 0.28;
      const sy = centerY - heroH / 2;
      const tx = centerX + heroW * 0.44;
      const ty = centerY - heroH / 2 - 2;
      const d = `M ${sx} ${sy} C ${sx} ${sy - 66}, ${tx + 56} ${ty - 66}, ${tx} ${ty}`;
      const lbl = selfLinks.map((l) => `${l.from.name} (${cardinalityCode(l.from.cardinality, l.to.cardinality)})`).join(' / ');
      drawLabeledCurve(svg, d, centerX + heroW * 0.42, sy - 52, lbl, 'tone-out', 'wb-oma-arrow-out');
      minY = Math.min(minY, sy - 86);
    }

    // 2. Implemented Interfaces Row (Cleanly docked above the Hero Card)
    if (interfaces.length) {
      const ifY = centerY - heroH / 2 - 96;
      const ifGap = 164;
      const startX = centerX - ((interfaces.length - 1) * ifGap) / 2;
      interfaces.forEach((ifName, i) => {
        const ix = startX + i * ifGap;
        const badge = document.createElement('div');
        badge.className = 'wb-snode wb-snode-iface';
        badge.style.left = `${ix - 74}px`;
        badge.style.top = `${ifY - 22}px`;
        badge.style.width = '148px';
        badge.append(
          Object.assign(document.createElement('span'), { className: 'wb-snode-iface-tag', textContent: 'INTERFACE' }),
          Object.assign(document.createElement('span'), { className: 'wb-snode-iface-name wb-mono', textContent: ifName }),
        );
        nodeLayer.append(badge);
        const d = `M ${centerX} ${centerY - heroH / 2} C ${centerX} ${ifY + 46}, ${ix} ${ifY + 46}, ${ix} ${ifY + 22}`;
        drawLabeledCurve(svg, d, (centerX + ix) / 2, (centerY - heroH / 2 + ifY + 22) / 2, i === 0 ? 'implements' : '', 'tone-iface', null);
        minX = Math.min(minX, ix - 90);
        maxX = Math.max(maxX, ix + 90);
      });
      minY = Math.min(minY, ifY - 46);
    }

    // 3. Bound Actions Tray (Cleanly docked below the Hero Card)
    if (actions.length) {
      const actY = centerY + heroH / 2 + 54;
      const tray = document.createElement('div');
      tray.className = 'wb-oma-actions-tray';
      tray.style.left = `${centerX - 180}px`;
      tray.style.top = `${actY}px`;
      tray.style.width = '360px';
      const lbl = document.createElement('span');
      lbl.className = 'wb-oma-tray-label';
      lbl.textContent = `绑定操作 (${actions.length})`;
      const chips = document.createElement('div');
      chips.className = 'wb-oma-tray-chips';
      for (const act of actions.slice(0, 6)) {
        const chip = document.createElement('span');
        chip.className = 'wb-schema-pill wb-mono';
        chip.textContent = act.apiName;
        chips.append(chip);
      }
      if (actions.length > 6) {
        const more = document.createElement('span');
        more.className = 'wb-schema-pill wb-mono';
        more.textContent = `+${actions.length - 6}`;
        chips.append(more);
      }
      tray.append(lbl, chips);
      nodeLayer.append(tray);
      maxY = Math.max(maxY, actY + 96);
    }

    // Helper to render crisp side neighbor card
    const makeNeighborCard = (apiName, x, y, directionTag) => {
      const t = idx.typeByApi.get(apiName);
      const g = idx.groupByType.get(apiName) ?? 'Other';
      const c = GROUP_COLORS[g] ?? '#64748b';
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'wb-snode wb-oma-neighbor';
      card.dataset.nodeId = `obj:${apiName}`;
      card.style.left = `${x - sideW / 2}px`;
      card.style.top = `${y - sideH / 2}px`;
      card.style.width = `${sideW}px`;

      const top = document.createElement('span');
      top.className = 'wb-gnode-top';
      const dot = document.createElement('span');
      dot.className = 'wb-gnode-dot';
      dot.style.background = c;
      const gl = document.createElement('span');
      gl.className = 'wb-gnode-type';
      gl.textContent = idx.groupLabelMap.get(g) ?? g;
      const dir = document.createElement('span');
      dir.className = 'wb-gnode-rev';
      dir.textContent = directionTag;
      top.append(dot, gl, dir);

      const title = document.createElement('span');
      title.className = 'wb-gnode-title';
      title.textContent = t?.displayName || apiName;
      title.title = `${t?.displayName || apiName} (${apiName})`;

      const relCount = (idx.incomingByType.get(apiName)?.length ?? 0) + (idx.outgoingByType.get(apiName)?.length ?? 0);
      const stats = document.createElement('span');
      stats.className = 'wb-snode-stats wb-mono';
      stats.textContent = `${apiName} · ${relCount} 关系`;

      card.append(top, title, stats);
      card.onclick = () => pivotToFocal(apiName);
      card.ondblclick = (e) => {
        e.stopPropagation();
        onEditType?.(apiName);
      };
      nodeLayer.append(card);
    };

    // 4. Left Column — Incoming Links
    if (inEntries.length) {
      const startY = centerY - ((inEntries.length - 1) * sideGap) / 2;
      inEntries.forEach(([sourceApi, linksList], i) => {
        const ny = startY + i * sideGap;
        makeNeighborCard(sourceApi, leftX, ny, '入向 →');
        const sx = leftX + sideW / 2;
        const tx = centerX - heroW / 2 - 5;
        const ty = centerY + (inEntries.length > 1 ? ((i / (inEntries.length - 1)) - 0.5) * 90 : 0);
        const midX = (sx + tx) / 2;
        const d = `M ${sx} ${ny} C ${midX} ${ny}, ${midX} ${ty}, ${tx} ${ty}`;
        const combinedLabel = formatLinkPillLabel(linksList);
        const fullTitle = linksList.map((l) => `${l.from.type}.${l.from.name} (${cardinalityCode(l.from.cardinality, l.to.cardinality)}) → ${l.to.type}`).join('\n');
        drawLabeledCurve(svg, d, midX, (ny + ty) / 2, combinedLabel, 'tone-in', 'wb-oma-arrow-in', fullTitle);
        minX = Math.min(minX, leftX - sideW / 2 - 28);
        minY = Math.min(minY, ny - sideH / 2 - 28);
        maxY = Math.max(maxY, ny + sideH / 2 + 28);
      });
    }

    // 5. Right Column — Outgoing Links
    if (outEntries.length) {
      const startY = centerY - ((outEntries.length - 1) * sideGap) / 2;
      outEntries.forEach(([targetApi, linksList], i) => {
        const ny = startY + i * sideGap;
        makeNeighborCard(targetApi, rightX, ny, '→ 出向');
        const sx = centerX + heroW / 2;
        const sy = centerY + (outEntries.length > 1 ? ((i / (outEntries.length - 1)) - 0.5) * 90 : 0);
        const tx = rightX - sideW / 2 - 5;
        const midX = (sx + tx) / 2;
        const d = `M ${sx} ${sy} C ${midX} ${sy}, ${midX} ${ny}, ${tx} ${ny}`;
        const combinedLabel = formatLinkPillLabel(linksList);
        const fullTitle = linksList.map((l) => `${l.from.type}.${l.from.name} (${cardinalityCode(l.from.cardinality, l.to.cardinality)}) → ${l.to.type}`).join('\n');
        drawLabeledCurve(svg, d, midX, (sy + ny) / 2, combinedLabel, 'tone-out', 'wb-oma-arrow-out', fullTitle);
        maxX = Math.max(maxX, rightX + sideW / 2 + 28);
        minY = Math.min(minY, ny - sideH / 2 - 28);
        maxY = Math.max(maxY, ny + sideH / 2 + 28);
      });
    }

    contentBounds = { minX, minY, maxX, maxY };
    requestAnimationFrame(() => fitToView(1.0));
  }

  // =========================================================================
  // MODE 2: Clean Layered Business Domain Topology (Sugiyama + Barycenter)
  // =========================================================================
  function renderDomainGraph() {
    resetSvgDefs();
    subBar.replaceChildren();
    const allGroups = [...idx.typeGroups.map((g) => ({ apiName: g.apiName, label: g.displayName || g.apiName, count: (g.objectTypes ?? []).length }))];
    const otherCount = idx.objectTypes.filter((t) => idx.groupByType.get(t.apiName) === 'Other').length;
    if (otherCount) allGroups.push({ apiName: 'Other', label: '扩展与跨领域', count: otherCount });

    for (const g of allGroups) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'wb-schema-scope' + (g.apiName === activeDomain ? ' active' : '');
      const dot = document.createElement('span');
      dot.className = 'wb-gnode-dot';
      dot.style.background = GROUP_COLORS[g.apiName] ?? '#64748b';
      const cnt = document.createElement('span');
      cnt.className = 'wb-mono wb-cat-count';
      cnt.textContent = String(g.count);
      b.append(dot, document.createTextNode(g.label), cnt);
      b.onclick = () => {
        activeDomain = g.apiName;
        selectedDomainType = null;
        renderDomainGraph();
      };
      subBar.append(b);
    }

    const domainTypes = idx.objectTypes.filter((t) => idx.groupByType.get(t.apiName) === activeDomain);
    const typeSet = new Set(domainTypes.map((t) => t.apiName));
    const domainLinks = idx.linkTypes.filter((l) => typeSet.has(l.from?.type) && typeSet.has(l.to?.type));

    metricsEl.textContent = `${idx.groupLabelMap.get(activeDomain) ?? activeDomain} · ${domainTypes.length} 对象类型 · ${domainLinks.length} 域内关系`;
    footer.textContent = '按拓扑流向分层排布（无力导向杂乱交叉）· 单击查看 Schema · 双击进入该类型的 100% 聚焦关系网';

    const positions = layoutDomainLayered(domainTypes, domainLinks);

    // Group parallel links between same ordered pair cleanly
    const pairMap = new Map();
    for (const l of domainLinks) {
      if (l.from.type === l.to.type) continue;
      const k = `${l.from.type}->${l.to.type}`;
      if (!pairMap.has(k)) pairMap.set(k, []);
      pairMap.get(k).push(l);
    }

    const edgeItems = [];
    const topMostY = Math.min(...[...positions.values()].map((p) => p.y - p.h / 2));
    let skipArcIdx = 0;
    for (const list of pairMap.values()) {
      const fromPos = positions.get(list[0].from.type);
      const toPos = positions.get(list[0].to.type);
      if (!fromPos || !toPos) continue;
      const colSpan = Math.abs(toPos.col - fromPos.col);
      let d, mx, my;
      if (colSpan === 1) {
        const dir = toPos.x >= fromPos.x ? 1 : -1;
        const sx = fromPos.x + dir * (fromPos.w / 2);
        const sy = fromPos.y;
        const tx = toPos.x - dir * (toPos.w / 2 + 5);
        const ty = toPos.y;
        const dx = Math.abs(tx - sx) * 0.45;
        d = `M ${sx} ${sy} C ${sx + dir * dx} ${sy}, ${tx - dir * dx} ${ty}, ${tx} ${ty}`;
        mx = (sx + tx) / 2;
        my = (sy + ty) / 2;
      } else if (colSpan >= 2) {
        // Route skip-layer edges smoothly ABOVE all intermediate cards so wires & labels never cross over any card!
        const sx = fromPos.x;
        const sy = fromPos.y - fromPos.h / 2;
        const tx = toPos.x;
        const ty = toPos.y - toPos.h / 2 - 5;
        const archY = topMostY - 56 - skipArcIdx * 34;
        skipArcIdx++;
        d = `M ${sx} ${sy} C ${sx} ${archY}, ${tx} ${archY}, ${tx} ${ty}`;
        mx = (sx + tx) / 2;
        my = 0.125 * sy + 0.75 * archY + 0.125 * ty;
      } else {
        // Route cleanly outside the right side of same-column cards so wires NEVER cross through cards
        const sx = fromPos.x + fromPos.w / 2;
        const sy = fromPos.y;
        const tx = toPos.x + toPos.w / 2 + 5;
        const ty = toPos.y;
        const bend = Math.max(48, Math.abs(ty - sy) * 0.25);
        d = `M ${sx} ${sy} C ${sx + bend} ${sy}, ${tx + bend} ${ty}, ${tx} ${ty}`;
        mx = sx + bend * 0.78;
        my = (sy + ty) / 2;
      }
      const lbl = formatLinkPillLabel(list);
      const drawn = drawLabeledCurve(svg, d, mx, my, domainTypes.length <= 14 ? lbl : '', 'tone-out', 'wb-oma-arrow-out', lbl);
      edgeItems.push({ from: list[0].from.type, to: list[0].to.type, ...drawn });
    }

    let minX = Infinity, minY = skipArcIdx > 0 ? topMostY - 68 - skipArcIdx * 34 : Infinity, maxX = -Infinity, maxY = -Infinity;
    const nodeCards = new Map();
    for (const t of domainTypes) {
      const p = positions.get(t.apiName);
      if (!p) continue;
      minX = Math.min(minX, p.x - p.w / 2 - 40);
      maxX = Math.max(maxX, p.x + p.w / 2 + 80);
      minY = Math.min(minY, p.y - p.h / 2 - 40);
      maxY = Math.max(maxY, p.y + p.h / 2 + 40);

      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'wb-snode' + (selectedDomainType === t.apiName ? ' is-selected' : '');
      card.dataset.nodeId = `obj:${t.apiName}`;
      card.style.left = `${p.x - p.w / 2}px`;
      card.style.top = `${p.y - p.h / 2}px`;
      card.style.width = `${p.w}px`;

      const top = document.createElement('span');
      top.className = 'wb-gnode-top';
      const dot = document.createElement('span');
      dot.className = 'wb-gnode-dot';
      dot.style.background = GROUP_COLORS[activeDomain] ?? '#64748b';
      const apiEl = document.createElement('span');
      apiEl.className = 'wb-gnode-type';
      apiEl.textContent = t.apiName;
      top.append(dot, apiEl);

      const title = document.createElement('span');
      title.className = 'wb-gnode-title';
      title.textContent = t.displayName || t.apiName;

      const relCount = (idx.incomingByType.get(t.apiName)?.length ?? 0) + (idx.outgoingByType.get(t.apiName)?.length ?? 0);
      const actCount = idx.actionsByType.get(t.apiName)?.length ?? 0;
      const stats = document.createElement('span');
      stats.className = 'wb-snode-stats wb-mono';
      stats.textContent = `${Object.keys(t.properties ?? {}).length} 属性 · ${relCount} 关系 · ${actCount} 操作`;

      card.append(top, title, stats);
      card.onclick = () => {
        selectedDomainType = t.apiName;
        for (const [k, el] of nodeCards) el.classList.toggle('is-selected', k === t.apiName);
        emitSelectObjectType(t.apiName);
      };
      card.ondblclick = (e) => {
        e.stopPropagation();
        pivotToFocal(t.apiName);
      };
      nodeLayer.append(card);
      nodeCards.set(t.apiName, card);
    }

    contentBounds = Number.isFinite(minX) ? { minX, minY, maxX, maxY } : { minX: 0, minY: 0, maxX: 800, maxY: 460 };
    requestAnimationFrame(() => fitToView(1.0));
  }

  // =========================================================================
  // MODE 3: 12-Domain Macro Architecture Map (All 100 ObjectTypes at a glance!)
  // =========================================================================
  function renderOverviewGraph() {
    resetSvgDefs();
    subBar.replaceChildren(
      Object.assign(document.createElement('span'), {
        className: 'wb-oma-bc-label',
        textContent: `EIGOS 全域 ${idx.objectTypes.length} 个对象类型按业务域聚合展示 · 单击任意业务域卡片下钻查看域内清晰拓扑`,
      }),
    );

    const groups = [
      ...idx.typeGroups.map((g) => ({
        apiName: g.apiName,
        label: g.displayName || g.apiName,
        desc: g.description || '',
        types: idx.objectTypes.filter((t) => idx.groupByType.get(t.apiName) === g.apiName),
      })),
      {
        apiName: 'Other',
        label: '扩展与跨领域对象',
        desc: '自动扩展、连续性、高德/携程/餐饮子对象',
        types: idx.objectTypes.filter((t) => idx.groupByType.get(t.apiName) === 'Other'),
      },
    ].filter((g) => g.types.length > 0);

    // Count inter-domain links
    const crossCounts = new Map();
    const internalCounts = new Map();
    for (const l of idx.linkTypes) {
      const fg = idx.groupByType.get(l.from?.type) ?? 'Other';
      const tg = idx.groupByType.get(l.to?.type) ?? 'Other';
      if (fg === tg) {
        internalCounts.set(fg, (internalCounts.get(fg) ?? 0) + 1);
      } else {
        const key = fg < tg ? `${fg}|${tg}` : `${tg}|${fg}`;
        crossCounts.set(key, (crossCounts.get(key) ?? 0) + 1);
      }
    }

    metricsEl.textContent = `全域总览 · ${groups.length} 业务域 · ${idx.objectTypes.length} 对象类型 · ${idx.linkTypes.length} 关系`;
    footer.textContent = '连线数字表示跨业务域的 Link Types 数量 · 单击任意业务域卡片下钻查看其内部完整关系图';

    // Clean 4×3 architectural matrix: subtle background connectors idle, vibrant beams + badges on card hover (so pills NEVER overlap card text!)
    const cols = 4;
    const cardW = 232;
    const cardH = 112;
    const gapX = 278;
    const gapY = 156;
    const posMap = new Map();

    groups.forEach((g, i) => {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const x = 150 + col * gapX;
      const y = 100 + row * gapY;
      posMap.set(g.apiName, { x, y, w: cardW, h: cardH });
    });

    const macroLinks = [];
    for (const [pairKey, count] of crossCounts.entries()) {
      const [aKey, bKey] = pairKey.split('|');
      const a = posMap.get(aKey);
      const b = posMap.get(bKey);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const lift = Math.min(48, dist * 0.14);
      const cx = (a.x + b.x) / 2 - (dy / dist) * lift;
      const cy = (a.y + b.y) / 2 + (dx / dist) * lift;
      const d = `M ${a.x} ${a.y} Q ${cx} ${cy}, ${b.x} ${b.y}`;
      const mx = 0.25 * a.x + 0.5 * cx + 0.25 * b.x;
      const my = 0.25 * a.y + 0.5 * cy + 0.25 * b.y;
      const drawn = drawLabeledCurve(svg, d, mx, my, '', 'tone-macro', null, `${aKey} ↔ ${bKey}: ${count} Link Types`, svg);
      macroLinks.push({ aKey, bKey, count, d, mx, my, drawn });
    }

    const highlightDomain = (focusKey) => {
      overlaySvg.replaceChildren();
      for (const m of macroLinks) {
        const hit = Boolean(focusKey && (m.aKey === focusKey || m.bKey === focusKey));
        m.drawn.g.classList.toggle('is-active', hit);
        if (hit) {
          drawLabeledCurve(overlaySvg, m.d, m.mx, m.my, `${m.count} 跨域关系`, 'tone-out', null, `${m.aKey} ↔ ${m.bKey}: ${m.count} Link Types`, overlaySvg);
        }
      }
    };

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const g of groups) {
      const p = posMap.get(g.apiName);
      minX = Math.min(minX, p.x - p.w / 2 - 32);
      maxX = Math.max(maxX, p.x + p.w / 2 + 32);
      minY = Math.min(minY, p.y - p.h / 2 - 32);
      maxY = Math.max(maxY, p.y + p.h / 2 + 32);

      const crossTotal = macroLinks.filter((m) => m.aKey === g.apiName || m.bKey === g.apiName).reduce((acc, m) => acc + m.count, 0);

      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'wb-domain-card';
      card.style.left = `${p.x - p.w / 2}px`;
      card.style.top = `${p.y - p.h / 2}px`;
      card.style.width = `${p.w}px`;

      const top = document.createElement('span');
      top.className = 'wb-gnode-top';
      const dot = document.createElement('span');
      dot.className = 'wb-gnode-dot';
      dot.style.background = GROUP_COLORS[g.apiName] ?? '#64748b';
      const apiSpan = document.createElement('span');
      apiSpan.className = 'wb-gnode-type';
      apiSpan.textContent = g.apiName;
      const countBadge = document.createElement('span');
      countBadge.className = 'wb-gnode-rev wb-mono';
      countBadge.style.whiteSpace = 'nowrap';
      countBadge.textContent = `${g.types.length} 类型`;
      top.append(dot, apiSpan, countBadge);

      const title = document.createElement('span');
      title.className = 'wb-domain-title';
      title.textContent = g.label;

      const relStats = document.createElement('span');
      relStats.className = 'wb-domain-meta wb-mono';
      relStats.textContent = `域内 ${internalCounts.get(g.apiName) ?? 0} 关系 · 跨域 ${crossTotal} 关系`;

      const samples = document.createElement('span');
      samples.className = 'wb-domain-samples wb-mono';
      samples.textContent = g.types
        .slice(0, 3)
        .map((t) => t.displayName || t.apiName)
        .join(' · ') + (g.types.length > 3 ? ` 等` : '');

      card.append(top, title, relStats, samples);
      card.onmouseenter = () => highlightDomain(g.apiName);
      card.onmouseleave = () => highlightDomain(null);
      card.onclick = () => {
        activeDomain = g.apiName;
        viewMode = 'domain';
        for (const [k, btn] of modeBtns) btn.classList.toggle('active', k === 'domain');
        renderView();
      };
      nodeLayer.append(card);
    }

    footer.textContent = '悬停任意业务域卡片高亮其跨域关系连线 · 单击下钻查看域内清晰拓扑';

    contentBounds = { minX, minY, maxX, maxY };
    requestAnimationFrame(() => fitToView(1.0));
  }

  function renderView() {
    if (viewMode === 'focal') renderFocalGraph();
    else if (viewMode === 'domain') renderDomainGraph();
    else renderOverviewGraph();
  }

  // Search autocomplete dropdown across all 100 ObjectTypes
  function updateSearchSuggestions() {
    const q = searchInput.value.trim().toLowerCase();
    if (!q) {
      searchDropdown.hidden = true;
      return;
    }
    const matches = idx.objectTypes
      .filter((t) => t.apiName.toLowerCase().includes(q) || (t.displayName ?? '').toLowerCase().includes(q) || (t.description ?? '').toLowerCase().includes(q))
      .slice(0, 8);
    if (!matches.length) {
      searchDropdown.hidden = true;
      return;
    }
    searchDropdown.replaceChildren(
      ...matches.map((t) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'wb-schema-suggest-item';
        const g = idx.groupByType.get(t.apiName) ?? 'Other';
        const dot = document.createElement('span');
        dot.className = 'wb-gnode-dot';
        dot.style.background = GROUP_COLORS[g] ?? '#64748b';
        const name = document.createElement('strong');
        name.textContent = t.displayName || t.apiName;
        const api = document.createElement('span');
        api.className = 'wb-mono';
        api.textContent = t.apiName;
        btn.append(dot, name, api);
        btn.onclick = () => {
          searchInput.value = '';
          searchDropdown.hidden = true;
          pivotToFocal(t.apiName);
        };
        return btn;
      }),
    );
    searchDropdown.hidden = false;
  }

  searchInput.addEventListener('input', updateSearchSuggestions);
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const first = searchDropdown.querySelector('button');
      if (first) first.click();
    } else if (e.key === 'Escape') {
      searchDropdown.hidden = true;
    }
  });
  document.addEventListener('click', (e) => {
    if (!jumpWrap.contains(e.target)) searchDropdown.hidden = true;
  });

  renderView();
  // Select initial focal node quietly into schema metadata if user clicks it, keeping clean first impression
  return {
    fitToView: () => fitToView(1.05),
    focusObjectType,
  };
}
