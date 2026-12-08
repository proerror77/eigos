import { icon } from './icons.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const TYPE_SWATCHES = ['#1b5cff', '#108a52', '#c77700', '#6d4aff', '#0f766e', '#d6362b', '#475569'];

function typeColor(typeName, allTypes) {
  const idx = allTypes.indexOf(typeName);
  return TYPE_SWATCHES[(idx >= 0 ? idx : 0) % TYPE_SWATCHES.length];
}

function refKey(ref) {
  return `${ref.type}::${ref.id}`;
}

function svgNode(tag, attrs = {}, text) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Computes non-overlapping coordinates using BFS depth layers (layered flow)
 * or concentric rings (radial hub), guaranteeing clean margins between all cards.
 */
function computeLayout(graph, rootRef, mode, compact = false) {
  const nodes = graph.nodes ?? [];
  const edges = graph.edges ?? [];
  const rootId = rootRef ? refKey(rootRef) : nodes[0] ? refKey(nodes[0].ref) : '';
  const adj = new Map();
  for (const n of nodes) adj.set(refKey(n.ref), []);
  for (const e of edges) {
    const a = refKey(e.from);
    const b = refKey(e.to);
    if (adj.has(a)) adj.get(a).push(b);
    if (adj.has(b)) adj.get(b).push(a);
  }

  const depth = new Map();
  const queue = [];
  if (rootId && adj.has(rootId)) {
    depth.set(rootId, 0);
    queue.push(rootId);
  }
  while (queue.length) {
    const cur = queue.shift();
    const d = depth.get(cur);
    for (const nxt of adj.get(cur) ?? []) {
      if (!depth.has(nxt)) {
        depth.set(nxt, d + 1);
        queue.push(nxt);
      }
    }
  }
  for (const n of nodes) {
    const k = refKey(n.ref);
    if (!depth.has(k)) depth.set(k, 1);
  }

  const byLayer = new Map();
  for (const n of nodes) {
    const d = depth.get(refKey(n.ref)) ?? 0;
    if (!byLayer.has(d)) byLayer.set(d, []);
    byLayer.get(d).push(n);
  }

  const positions = new Map();
  const cardW = compact ? 184 : 224;
  const cardH = compact ? 70 : 78;

  if (mode === 'radial') {
    const cx = 480;
    const cy = 300;
    for (const [layer, list] of byLayer.entries()) {
      list.sort((a, b) => a.ref.type.localeCompare(b.ref.type) || a.ref.id.localeCompare(b.ref.id));
      if (layer === 0) {
        positions.set(refKey(list[0].ref), { x: cx, y: cy, layer });
      } else {
        const radiusX = Math.max(250, layer * 240 + Math.max(0, list.length - 6) * 24);
        const radiusY = Math.max(195, layer * 175 + Math.max(0, list.length - 6) * 18);
        list.forEach((n, idx) => {
          const angle = -Math.PI / 2 + (idx / Math.max(1, list.length)) * Math.PI * 2;
          positions.set(refKey(n.ref), {
            x: cx + Math.cos(angle) * radiusX,
            y: cy + Math.sin(angle) * radiusY,
            layer,
          });
        });
      }
    }
  } else {
    const layers = [...byLayer.keys()].sort((a, b) => a - b);
    // Initial deterministic order by type & id
    for (const l of layers) {
      byLayer.get(l).sort((a, b) => a.ref.type.localeCompare(b.ref.type) || a.ref.id.localeCompare(b.ref.id));
    }
    // Barycenter crossing-minimization sweeps (forward, backward, forward)
    const orderMap = new Map();
    const syncOrder = () => {
      for (const l of layers) {
        byLayer.get(l).forEach((n, i) => orderMap.set(refKey(n.ref), i));
      }
    };
    const barycenterSort = (l, refLayer) => {
      const list = byLayer.get(l);
      const refSet = new Set((byLayer.get(refLayer) ?? []).map((n) => refKey(n.ref)));
      const score = (n) => {
        const k = refKey(n.ref);
        const nbrs = (adj.get(k) ?? []).filter((nb) => refSet.has(nb));
        if (!nbrs.length) return orderMap.get(k) ?? 0;
        return nbrs.reduce((acc, nb) => acc + (orderMap.get(nb) ?? 0), 0) / nbrs.length;
      };
      list.sort((a, b) => {
        const diff = score(a) - score(b);
        return Math.abs(diff) > 0.001 ? diff : a.ref.type.localeCompare(b.ref.type) || a.ref.id.localeCompare(b.ref.id);
      });
    };
    syncOrder();
    for (let pass = 0; pass < 3; pass++) {
      for (let i = 1; i < layers.length; i++) {
        barycenterSort(layers[i], layers[i - 1]);
        syncOrder();
      }
      for (let i = layers.length - 2; i >= 0; i--) {
        barycenterSort(layers[i], layers[i + 1]);
        syncOrder();
      }
    }

    const colGap = compact ? 268 : 368;
    const rowGap = compact ? 96 : 118;
    let maxRows = 1;
    for (const l of layers) maxRows = Math.max(maxRows, byLayer.get(l).length);
    const totalH = Math.max(440, maxRows * rowGap + 120);
    for (const l of layers) {
      const list = byLayer.get(l);
      const x = 144 + l * colGap;
      const bandH = (list.length - 1) * rowGap;
      const startY = totalH / 2 - bandH / 2;
      list.forEach((n, idx) => {
        positions.set(refKey(n.ref), { x, y: startY + idx * rowGap, layer: l });
      });
    }
  }

  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const pos of positions.values()) {
    minX = Math.min(minX, pos.x - cardW / 2 - 48);
    maxX = Math.max(maxX, pos.x + cardW / 2 + 48);
    minY = Math.min(minY, pos.y - cardH / 2 - 48);
    maxY = Math.max(maxY, pos.y + cardH / 2 + 48);
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 860;
    maxY = 520;
  }
  return {
    positions,
    cardW,
    cardH,
    bounds: { minX, minY, width: Math.max(640, maxX - minX), height: Math.max(420, maxY - minY) },
  };
}

export function createGraphCanvas(container, { graph, rootRef, titleOf, onSelectNode, onExpandNode, mode = 'layered', compact = false, searchTerm = '', hiddenTypes = new Set() }) {
  container.replaceChildren();
  const visibleNodes = (graph.nodes ?? []).filter((n) => !hiddenTypes.has(n.ref.type));
  const visibleKeys = new Set(visibleNodes.map((n) => refKey(n.ref)));
  const visibleEdges = (graph.edges ?? []).filter((e) => visibleKeys.has(refKey(e.from)) && visibleKeys.has(refKey(e.to)));
  const allTypes = [...new Set((graph.nodes ?? []).map((n) => n.ref.type))].sort();

  const { positions, cardW, cardH, bounds } = computeLayout({ nodes: visibleNodes, edges: visibleEdges }, rootRef, mode, compact);

  const stage = document.createElement('div');
  stage.className = 'wb-graph-viewport';

  const world = document.createElement('div');
  world.className = 'wb-graph-world';
  world.style.width = `${bounds.width}px`;
  world.style.height = `${bounds.height}px`;

  const svg = svgNode('svg', {
    class: 'wb-graph-edges',
    viewBox: `${bounds.minX} ${bounds.minY} ${bounds.width} ${bounds.height}`,
    width: bounds.width,
    height: bounds.height,
  });

  const defs = svgNode('defs');
  const marker = svgNode('marker', {
    id: 'wb-arrow',
    viewBox: '0 0 10 10',
    refX: '8.5',
    refY: '5',
    markerWidth: '6.5',
    markerHeight: '6.5',
    orient: 'auto-start-reverse',
  });
  marker.append(svgNode('path', { d: 'M1 1.5 L9 5 L1 8.5 z', fill: '#7f8590' }));
  const markerActive = svgNode('marker', {
    id: 'wb-arrow-active',
    viewBox: '0 0 10 10',
    refX: '8.5',
    refY: '5',
    markerWidth: '6.5',
    markerHeight: '6.5',
    orient: 'auto-start-reverse',
  });
  markerActive.append(svgNode('path', { d: 'M1 1.5 L9 5 L1 8.5 z', fill: '#1b5cff' }));
  defs.append(marker, markerActive);
  svg.append(defs);

  const edgeRefs = [];
  // Merge reciprocal edges between the same node pair into one clean directional link so wires and labels never double-stack.
  const mergedEdges = [];
  const edgeByPair = new Map();
  for (const edge of visibleEdges) {
    const fk = refKey(edge.from);
    const tk = refKey(edge.to);
    const fromPos = positions.get(fk);
    const toPos = positions.get(tk);
    if (!fromPos || !toPos) continue;
    const pairKey = fk < tk ? `${fk}|${tk}` : `${tk}|${fk}`;
    const existing = edgeByPair.get(pairKey);
    const label = edge.name || edge.type || '';
    if (existing) {
      if (fromPos.layer < toPos.layer && existing.fromPos.layer >= existing.toPos.layer) {
        existing.edge = edge;
        existing.fk = fk;
        existing.tk = tk;
        existing.fromPos = fromPos;
        existing.toPos = toPos;
        existing.primaryLabel = label;
      } else if (label && !existing.labels.includes(label)) {
        existing.labels.push(label);
      }
      continue;
    }
    const entry = { edge, fk, tk, fromPos, toPos, primaryLabel: label, labels: label ? [label] : [] };
    edgeByPair.set(pairKey, entry);
    mergedEdges.push(entry);
  }

  const occupiedLabels = [];
  const labelCollides = (x, y, w, h) =>
    occupiedLabels.some((b) => !(x + w / 2 + 4 < b.x - b.w / 2 || x - w / 2 - 4 > b.x + b.w / 2 || y + h / 2 + 3 < b.y - b.h / 2 || y - h / 2 - 3 > b.y + b.h / 2));

  const cubicPoint = (p0, p1, p2, p3, t) => {
    const u = 1 - t;
    return {
      x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
      y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
    };
  };

  for (const entry of mergedEdges) {
    const { edge, fk, tk, fromPos: from, toPos: to } = entry;
    let sx = from.x;
    let sy = from.y;
    let tx = to.x;
    let ty = to.y;
    let d;
    let pointAt;

    if (mode === 'layered' && Math.abs(to.x - from.x) > 40) {
      const dir = to.x >= from.x ? 1 : -1;
      sx = from.x + dir * (cardW / 2);
      tx = to.x - dir * (cardW / 2 + 5);
      const dx = Math.abs(tx - sx) * 0.46;
      const p0 = { x: sx, y: sy };
      const p1 = { x: sx + dir * dx, y: sy };
      const p2 = { x: tx - dir * dx, y: ty };
      const p3 = { x: tx, y: ty };
      d = `M ${p0.x} ${p0.y} C ${p1.x} ${p1.y}, ${p2.x} ${p2.y}, ${p3.x} ${p3.y}`;
      pointAt = (t) => cubicPoint(p0, p1, p2, p3, t);
    } else {
      const p0 = { x: sx, y: sy };
      const pm = { x: (sx + tx) / 2, y: (sy + ty) / 2 };
      const p3 = { x: tx, y: ty };
      d = `M ${sx} ${sy} Q ${pm.x} ${pm.y}, ${tx} ${ty}`;
      pointAt = (t) => ({
        x: (1 - t) * (1 - t) * p0.x + 2 * (1 - t) * t * pm.x + t * t * p3.x,
        y: (1 - t) * (1 - t) * p0.y + 2 * (1 - t) * t * pm.y + t * t * p3.y,
      });
    }

    const group = svgNode('g', { class: 'wb-edge-group', 'data-from': fk, 'data-to': tk });
    const path = svgNode('path', {
      d,
      class: 'wb-edge-path',
      'marker-end': 'url(#wb-arrow)',
    });
    const labelText = entry.primaryLabel || entry.labels[0] || '';
    const displayLabel = labelText.length > 16 ? labelText.slice(0, 15) + '…' : labelText;
    const labelW = Math.max(48, Math.min(134, displayLabel.length * 7.1 + 18));
    const labelH = 20;

    // Place pill directly along its own curve at staggered t offsets before falling back to vertical nudge
    let placed = null;
    for (const t of [0.5, 0.36, 0.64, 0.28, 0.72]) {
      const pt = pointAt(t);
      if (!labelCollides(pt.x, pt.y, labelW, labelH)) {
        placed = pt;
        break;
      }
    }
    if (!placed) {
      const mid = pointAt(0.5);
      placed = { x: mid.x, y: mid.y };
      for (let step = 0; step < 8 && labelCollides(placed.x, placed.y, labelW, labelH); step++) {
        const dir = step % 2 === 0 ? -1 : 1;
        placed.y = mid.y + dir * (Math.floor(step / 2) + 1) * 24;
      }
    }
    const lx = placed.x;
    const ly = placed.y;
    occupiedLabels.push({ x: lx, y: ly, w: labelW, h: labelH });

    const pill = svgNode('rect', {
      x: lx - labelW / 2,
      y: ly - labelH / 2,
      width: labelW,
      height: labelH,
      rx: 10,
      class: 'wb-edge-pill',
    });
    const text = svgNode('text', { x: lx, y: ly + 3.5, 'text-anchor': 'middle', class: 'wb-edge-label' }, displayLabel);
    if (entry.labels.length > 1) {
      group.append(svgNode('title', {}, entry.labels.join(' ↔ ')));
    }
    group.append(path, pill, text);
    svg.append(group);
    edgeRefs.push({ edge, fk, tk, group, path, fromType: edge.from.type, toType: edge.to.type });
  }

  const packetLayer = svgNode('g', { class: 'wb-packet-layer' });
  svg.append(packetLayer);
  world.append(svg);

  const nodeLayer = document.createElement('div');
  nodeLayer.className = 'wb-graph-nodes';
  const nodeCards = new Map();
  const rootKey = rootRef ? refKey(rootRef) : '';
  const queryLower = searchTerm.trim().toLowerCase();

  for (const obj of visibleNodes) {
    const key = refKey(obj.ref);
    const pos = positions.get(key);
    if (!pos) continue;
    const title = titleOf(obj);
    const matched = queryLower && (title.toLowerCase().includes(queryLower) || obj.ref.id.toLowerCase().includes(queryLower) || obj.ref.type.toLowerCase().includes(queryLower));
    const dimmed = queryLower && !matched;
    const swatch = typeColor(obj.ref.type, allTypes);

    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'wb-gnode' + (key === rootKey ? ' is-root' : '') + (matched ? ' is-match' : '') + (dimmed ? ' is-dim' : '');
    card.style.left = `${pos.x - bounds.minX - cardW / 2}px`;
    card.style.top = `${pos.y - bounds.minY - cardH / 2}px`;
    card.style.width = `${cardW}px`;
    card.dataset.key = key;
    card.dataset.type = obj.ref.type;

    const top = document.createElement('span');
    top.className = 'wb-gnode-top';
    const dot = document.createElement('span');
    dot.className = 'wb-gnode-dot';
    dot.style.background = swatch;
    const typeLabel = document.createElement('span');
    typeLabel.className = 'wb-gnode-type';
    typeLabel.textContent = obj.ref.type;
    const rev = document.createElement('span');
    rev.className = 'wb-gnode-rev';
    rev.textContent = obj.revision != null ? `r${obj.revision}` : obj.ref.id.slice(0, 6);
    top.append(dot, typeLabel, rev);

    const name = document.createElement('span');
    name.className = 'wb-gnode-title';
    name.textContent = title;
    name.title = `${title} (${obj.ref.type}/${obj.ref.id})`;

    const foot = document.createElement('span');
    foot.className = 'wb-gnode-id';
    const p = obj.properties ?? {};
    const friendlyMeta =
      (typeof p.address === 'string' && p.address) ||
      (typeof p.priceText === 'string' && `${p.productCategory ? p.productCategory + ' · ' : ''}${p.priceText}`) ||
      (typeof p.amountMinor === 'string' && `${p.currency ?? 'CNY'} ${(Number(p.amountMinor) / 100).toFixed(2)}`) ||
      (typeof p.city === 'string' && p.city) ||
      (typeof p.status === 'string' && `状态: ${p.status}`) ||
      (typeof p.tool === 'string' && `来源: ${p.tool}`) ||
      (obj.ref.id.length > 22 ? obj.ref.id.slice(0, 20) + '…' : obj.ref.id);
    foot.textContent = friendlyMeta;
    foot.title = obj.ref.id;

    card.append(top, name, foot);
    card.addEventListener('click', (event) => {
      event.stopPropagation();
      selectKey(key);
      onSelectNode?.(obj);
    });
    card.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      onExpandNode?.(obj.ref);
    });
    nodeLayer.append(card);
    nodeCards.set(key, { card, obj });
  }

  world.append(nodeLayer);
  stage.append(world);

  // Pan & zoom state with direct-manipulation readout.
  const cam = { scale: 1, x: 0, y: 0 };
  const zoomReadout = document.createElement('span');
  zoomReadout.className = 'wb-zoom-readout';

  function applyTransform() {
    world.style.transform = `translate(${cam.x}px, ${cam.y}px) scale(${cam.scale})`;
    zoomReadout.textContent = `${Math.round(cam.scale * 100)}%`;
  }

  function fitToView() {
    const w = stage.clientWidth || 760;
    const h = stage.clientHeight || 500;
    const padX = Math.min(32, Math.max(12, w * 0.04));
    const padY = Math.min(28, Math.max(12, h * 0.04));
    const sx = (w - padX * 2) / bounds.width;
    const sy = (h - padY * 2) / bounds.height;
    cam.scale = Math.max(0.24, Math.min(1.12, Math.min(sx, sy)));
    cam.x = (w - bounds.width * cam.scale) / 2;
    cam.y = (h - bounds.height * cam.scale) / 2;
    applyTransform();
  }

  function zoomBy(factor) {
    const w = stage.clientWidth || 760;
    const h = stage.clientHeight || 500;
    const next = Math.max(0.35, Math.min(2.2, cam.scale * factor));
    const ratio = next / cam.scale;
    cam.x = w / 2 - (w / 2 - cam.x) * ratio;
    cam.y = h / 2 - (h / 2 - cam.y) * ratio;
    cam.scale = next;
    applyTransform();
  }

  let dragging = false;
  let dragStart = { x: 0, y: 0, cx: 0, cy: 0 };
  stage.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.wb-gnode, .wb-graph-controls')) return;
    dragging = true;
    stage.classList.add('is-dragging');
    dragStart = { x: e.clientX, y: e.clientY, cx: cam.x, cy: cam.y };
    stage.setPointerCapture(e.pointerId);
  });
  stage.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    cam.x = dragStart.cx + (e.clientX - dragStart.x);
    cam.y = dragStart.cy + (e.clientY - dragStart.y);
    applyTransform();
  });
  const endDrag = () => {
    dragging = false;
    stage.classList.remove('is-dragging');
  };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);
  stage.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      zoomBy(e.deltaY < 0 ? 1.1 : 0.91);
    },
    { passive: false },
  );

  // Floating precision viewport controls.
  const controls = document.createElement('div');
  controls.className = 'wb-graph-controls';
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
    mkCtrl('缩小', 'zoomOut', () => zoomBy(0.85)),
    zoomReadout,
    mkCtrl('放大', 'zoomIn', () => zoomBy(1.18)),
    mkCtrl('适配视图', 'fit', fitToView),
  );
  stage.append(controls);
  container.append(stage);

  function selectKey(key) {
    for (const [k, { card }] of nodeCards.entries()) {
      card.classList.toggle('is-selected', k === key);
    }
    for (const item of edgeRefs) {
      const hit = item.fk === key || item.tk === key;
      item.group.classList.toggle('is-active', hit);
      item.path.setAttribute('marker-end', hit ? 'url(#wb-arrow-active)' : 'url(#wb-arrow)');
    }
  }

  /** Launches animated signal packets along graph edges & highlights matching nodes on live ingestion. */
  function pulseArrival(touchedTypes = []) {
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const matchAll = !touchedTypes.length;
    const hitNodes = [...nodeCards.values()].filter(({ obj }) => matchAll || touchedTypes.includes(obj.ref.type));
    const targets = hitNodes.length ? hitNodes : [...nodeCards.values()].slice(0, 3);

    for (const { card } of targets) {
      card.classList.remove('is-pulsing');
      void card.offsetWidth;
      card.classList.add('is-pulsing');
      setTimeout(() => card.classList.remove('is-pulsing'), 2600);
    }

    if (reduced) return;
    const activeEdges = edgeRefs.filter((e) => matchAll || touchedTypes.includes(e.toType) || touchedTypes.includes(e.fromType));
    const sampleEdges = (activeEdges.length ? activeEdges : edgeRefs).slice(0, 6);

    for (const item of sampleEdges) {
      item.group.classList.add('is-flowing');
      setTimeout(() => item.group.classList.remove('is-flowing'), 1800);
      const len = item.path.getTotalLength?.() ?? 0;
      if (!len) continue;
      const dot = svgNode('circle', { r: 4.5, class: 'wb-edge-packet' });
      packetLayer.append(dot);
      const start = performance.now();
      const duration = 950;
      const tick = (now) => {
        const t = Math.min(1, (now - start) / duration);
        const eased = 1 - Math.pow(1 - t, 3);
        const pt = item.path.getPointAtLength(eased * len);
        dot.setAttribute('cx', pt.x);
        dot.setAttribute('cy', pt.y);
        dot.setAttribute('opacity', String(t > 0.85 ? (1 - t) / 0.15 : 1));
        if (t < 1 && dot.isConnected) requestAnimationFrame(tick);
        else dot.remove();
      };
      requestAnimationFrame(tick);
    }
  }

  requestAnimationFrame(fitToView);
  if (rootKey && nodeCards.has(rootKey)) selectKey(rootKey);

  return {
    allTypes,
    fitToView,
    pulseArrival,
    selectKey,
    typeColor: (t) => typeColor(t, allTypes),
  };
}
