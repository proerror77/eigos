import { icon } from './icons.js';
import { createMapStudio } from './map-studio.js';
import { createGraphCanvas } from './graph-studio.js';

/**
 * Palantir Workshop-style Synchronized Command Center (`指挥总览`):
 * Links live Geospatial Map + live Operational Graph + Ontology KPIs + Real-Time Ingestion Pulses
 * in one cohesive screen built for external product showcases and operational oversight.
 */
export async function renderCommandCenter(container, api, { live, inspectObject, onRegisterControllers }) {
  const { state, element, button, empty, service, query, relatedObjects, titleOf, navigate } = api;

  const model = state.model;
  const objTypeCount = model?.objectTypes?.length ?? 0;
  const linkTypeCount = model?.linkTypes?.length ?? 0;
  const actionTypeCount = model?.actionTypes?.length ?? 0;
  const ifaceCount = model?.interfaceTypes?.length ?? 0;

  // --- 1. Executive KPI Strip (crisp single-line values + live SSE commit sync) ---
  const kpiGeoVal = element('strong', { class: 'wb-mono' }, '—');
  const kpiGeoSub = element('span', { class: 'wb-tele-sub' }, '全屏地理地图 →');
  const kpiCommitVal = element('strong', { class: 'wb-mono' }, `#${Number(live.state.commit || 0)}`);
  const kpiTaskSub = element('span', { class: 'wb-tele-sub' }, `活跃任务 ${live.state.counts.activeTasks}`);

  const mkKpi = (label, valueEl, subEl, onClick) => {
    const el = document.createElement(onClick ? 'button' : 'div');
    if (onClick) el.type = 'button';
    el.className = 'wb-tele-item' + (onClick ? ' wb-tele-link' : '');
    const subNode = typeof subEl === 'string' ? element('span', { class: 'wb-tele-sub' }, subEl) : subEl;
    el.append(
      element('div', { class: 'wb-tele-stack' }, element('span', { class: 'wb-tele-label' }, label), subNode ?? null),
      valueEl,
    );
    if (onClick) el.onclick = onClick;
    return el;
  };

  const kpiStrip = element(
    'div',
    { class: 'wb-telemetry-strip wb-cmd-kpis' },
    mkKpi('对象类型', element('strong', { class: 'wb-mono' }, String(objTypeCount)), '进入本体建模 →', () => navigate('model')),
    mkKpi('关系类型', element('strong', { class: 'wb-mono' }, String(linkTypeCount)), `${ifaceCount} 个接口契约`, () => navigate('model')),
    mkKpi('可执行操作', element('strong', { class: 'wb-mono' }, String(actionTypeCount)), '浏览对象探索 →', () => navigate('objects')),
    mkKpi('地理点位', kpiGeoVal, kpiGeoSub, () => navigate('map')),
    mkKpi('实时提交', kpiCommitVal, kpiTaskSub, () => navigate('scenarios')),
  );

  const unsubLive = live.subscribe(() => {
    kpiCommitVal.textContent = `#${Number(live.state.commit || 0)}`;
    kpiTaskSub.textContent = `活跃任务 ${live.state.counts.activeTasks}`;
  });

  // --- 2. Synchronized Dual-Stage (Live Map + Linked Operational Graph) ---
  const mapHost = element('div', { class: 'wb-map-host wb-cmd-map-host' });
  const graphHost = element('div', { class: 'wb-graph-host wb-cmd-graph-host' });
  const graphBadge = element('span', { class: 'wb-cmd-pane-meta wb-mono' }, '联动就绪');
  const mapBadge = element('span', { class: 'wb-cmd-pane-meta wb-mono' }, '高德 / Google / 暗色底图');

  const mapPane = element(
    'section',
    { class: 'surface wb-cmd-pane' },
    element(
      'header',
      { class: 'wb-cmd-pane-head' },
      element('div', { class: 'wb-cmd-pane-title' }, icon('map', 14), element('h2', {}, '地理空间态势')),
      mapBadge,
      button('全屏地图', () => navigate('map'), 'wb-cmd-pane-btn'),
    ),
    mapHost,
  );

  const graphPane = element(
    'section',
    { class: 'surface wb-cmd-pane' },
    element(
      'header',
      { class: 'wb-cmd-pane-head' },
      element('div', { class: 'wb-cmd-pane-title' }, icon('graph', 14), element('h2', {}, '联动本体关系网')),
      graphBadge,
      button('深度模拟', () => navigate('graph'), 'wb-cmd-pane-btn'),
    ),
    graphHost,
  );

  const dualStage = element('div', { class: 'wb-cmd-stage' }, mapPane, graphPane);

  // --- 3. Bottom Synchronized Showcase Strip (Live Entities + Ontology Modeling Quick-Launch) ---
  const bottomTabs = element('div', { class: 'wb-cmd-bottom-head' });
  const tabEntities = document.createElement('button');
  tabEntities.type = 'button';
  tabEntities.className = 'wb-subtab active';
  tabEntities.textContent = '实时业务实体联动';
  const tabModel = document.createElement('button');
  tabModel.type = 'button';
  tabModel.className = 'wb-subtab';
  tabModel.textContent = '本体域建模快捷入口';
  const pulseCta = button('触发全屏实时脉冲演示', () => {
    live.triggerDemoPulse(state.model?.objectTypes ?? []);
  }, 'primary');
  pulseCta.classList.add('wb-cmd-demo-btn');
  bottomTabs.append(tabEntities, tabModel, element('span', { class: 'spacer' }), pulseCta);

  const entitiesBody = element('div', { class: 'wb-cmd-entities' });
  const modelBody = element('div', { class: 'wb-cmd-domains', hidden: true });

  tabEntities.onclick = () => {
    tabEntities.classList.add('active');
    tabModel.classList.remove('active');
    entitiesBody.hidden = false;
    modelBody.hidden = true;
  };
  tabModel.onclick = () => {
    tabModel.classList.add('active');
    tabEntities.classList.remove('active');
    modelBody.hidden = false;
    entitiesBody.hidden = true;
  };

  const bottomCard = element('section', { class: 'surface wb-cmd-bottom' }, bottomTabs, entitiesBody, modelBody);

  container.replaceChildren(kpiStrip, dualStage, bottomCard);

  // --- 4. Wire Interactive Synchronization Between Map, Graph & Right Inspector ---
  let mapCtrl = null;
  let graphCtrl = null;
  let placeById = new Map();

  async function loadGraphForRef(ref, labelText) {
    if (!ref) return;
    state.graphRoot = ref;
    graphBadge.textContent = `${ref.type} · ${labelText ?? ref.id.slice(0, 14)}`;
    try {
      const data = await service('explore_graph', {
        object: ref,
        depth: 1,
        ...(state.scenario ? { scenarioId: state.scenario } : {}),
      });
      if (!graphHost.isConnected) return;
      if (!data.nodes?.length) {
        graphHost.replaceChildren(empty('该对象暂无展开关系。'));
        return;
      }
      graphCtrl = createGraphCanvas(graphHost, {
        graph: data,
        rootRef: ref,
        titleOf,
        mode: 'layered',
        compact: true,
        onSelectNode: (obj) => {
          void inspectObject(obj);
          // Bi-directional sync: clicking a Place inside the graph smoothly pans the Map to it!
          if (obj.ref.type === 'Place' && placeById.has(obj.ref.id)) {
            mapCtrl?.focusPoint(placeById.get(obj.ref.id));
          }
        },
        onExpandNode: (nextRef) => {
          void loadGraphForRef(nextRef);
        },
      });
      onRegisterControllers?.({
        graph: graphCtrl,
        mapPulse: () => mapCtrl?.pulse(),
      });
    } catch {
      graphHost.replaceChildren(empty('暂时无法读取联动关系图。'));
    }
  }

  mapCtrl = createMapStudio(mapHost, {
    titleOf,
    onSelectPoint: (point) => {
      void inspectObject(point);
      void loadGraphForRef(point.ref, titleOf(point));
    },
    onOpenGraph: (point) => {
      state.graphRoot = point.ref;
      navigate('graph');
    },
  });

  // Load Places, Routes, and primary RideRequest in parallel for fast command-center boot
  const [mapRes, routeRes, reqRes] = await Promise.all([
    service('map_objects', {
      query: { type: 'Place', limit: 60 },
      property: 'coordinates',
      ...(state.scenario ? { scenarioId: state.scenario } : {}),
    }).catch(() => ({ items: [] })),
    query({ type: 'Route', limit: 25 }).catch(() => ({ items: [] })),
    query({ type: 'RideRequest', limit: 5 }).catch(() => ({ items: [] })),
  ]);

  if (!container.isConnected) {
    mapCtrl.dispose();
    return () => {};
  }

  const points = mapRes.items ?? [];
  placeById = new Map(points.map((p) => [p.ref.id, p]));

  const arcs = [];
  for (const route of routeRes.items ?? []) {
    const [origins, dests] = await Promise.all([
      relatedObjects(route.ref, 'origin').catch(() => ({ items: [] })),
      relatedObjects(route.ref, 'destination').catch(() => ({ items: [] })),
    ]);
    const o = origins.items?.[0];
    const d = dests.items?.[0];
    const oPt = o ? placeById.get(o.ref.id) : null;
    const dPt = d ? placeById.get(d.ref.id) : null;
    const oCoord = oPt
      ? { lat: oPt.latitude, lon: oPt.longitude, crs: oPt.coordinateSystem }
      : o?.properties?.coordinates?.lat != null
        ? { lat: o.properties.coordinates.lat, lon: o.properties.coordinates.lng, crs: o.properties.coordinateSystem ?? 'gcj02' }
        : null;
    const dCoord = dPt
      ? { lat: dPt.latitude, lon: dPt.longitude, crs: dPt.coordinateSystem }
      : d?.properties?.coordinates?.lat != null
        ? { lat: d.properties.coordinates.lat, lon: d.properties.coordinates.lng, crs: d.properties.coordinateSystem ?? 'gcj02' }
        : null;
    if (oCoord && dCoord) {
      arcs.push({ id: route.ref.id, route, from: oCoord, to: dCoord, label: titleOf(route) });
    }
  }

  mapCtrl.setData(points, arcs);
  kpiGeoVal.textContent = String(points.length);
  kpiGeoSub.textContent = `${arcs.length} 条关联航线 →`;
  mapBadge.textContent = `${points.length} 地点 · ${arcs.length} 航线`;

  // Populate live synchronized entities chips (click any place or route -> syncs Map + Graph + Inspector!)
  const entityCards = [];
  for (const pt of points.slice(0, 6)) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'wb-cmd-entity-chip';
    card.append(
      element('span', { class: 'wb-gnode-dot', style: 'background:#1b5cff' }),
      element('div', { class: 'wb-cmd-entity-text' }, element('strong', {}, titleOf(pt)), element('span', { class: 'wb-mono' }, `${pt.latitude.toFixed(4)}°N, ${pt.longitude.toFixed(4)}°E`)),
    );
    card.onclick = () => {
      mapCtrl.focusPoint(pt);
      void inspectObject(pt);
      void loadGraphForRef(pt.ref, titleOf(pt));
    };
    entityCards.push(card);
  }
  for (const arc of arcs.slice(0, 4)) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'wb-cmd-entity-chip';
    card.append(
      element('span', { class: 'wb-gnode-dot', style: 'background:#108a52' }),
      element('div', { class: 'wb-cmd-entity-text' }, element('strong', {}, titleOf(arc.route)), element('span', { class: 'wb-mono' }, 'Route · 业务航线')),
    );
    card.onclick = () => {
      void inspectObject(arc.route);
      void loadGraphForRef(arc.route.ref, titleOf(arc.route));
    };
    entityCards.push(card);
  }
  entitiesBody.replaceChildren(...(entityCards.length ? entityCards : [empty('暂无业务实体数据。')]));

  // Populate Ontology Modeling domain quick-launch cards
  const groups = [
    { api: 'Travel', label: '出行域', focus: 'Route', color: '#1b5cff', desc: 'Place · Route · RideRequest · RideEstimate' },
    { api: 'Scheduling', label: '排程域', focus: 'SchedulePlan', color: '#108a52', desc: 'SchedulePlan · ScheduledActivity · Calendar' },
    { api: 'TimedTravel', label: '定时出行', focus: 'EventTrip', color: '#0e7490', desc: 'EventTrip · DidiRideOrder · FlightWatch' },
    { api: 'Services', label: '综合服务', focus: 'FliggyHotelBooking', color: '#6d4aff', desc: '酒店 · 机票 · 餐饮 · 电商综合服务对象' },
    { api: 'PersonalPlaces', label: '个人地点', focus: 'PersonalPlaceVersion', color: '#0f766e', desc: 'PersonalPlace · 版本化常用地址' },
    { api: 'Payments', label: '支付履约', focus: 'StripeSandboxOrder', color: '#b86b00', desc: '订单交接与独立支付回执' },
  ];
  modelBody.replaceChildren(
    ...groups.map((g) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wb-cmd-entity-chip';
      btn.append(
        element('span', { class: 'wb-gnode-dot', style: `background:${g.color}` }),
        element('div', { class: 'wb-cmd-entity-text' }, element('strong', {}, `${g.label} →`), element('span', { class: 'wb-mono' }, g.desc)),
      );
      btn.onclick = () => {
        state.modelFocusType = g.focus;
        navigate('model');
      };
      return btn;
    }),
  );

  // Choose the richest operational root for the initial linked graph
  const initialRoot = reqRes.items?.[0] ?? routeRes.items?.[0] ?? points[0];
  if (initialRoot?.ref) {
    await loadGraphForRef(initialRoot.ref, titleOf(initialRoot));
  } else {
    graphHost.replaceChildren(empty('暂无业务对象可展开关系。'));
  }

  onRegisterControllers?.({
    graph: graphCtrl,
    mapPulse: () => mapCtrl?.pulse(),
  });

  return () => {
    unsubLive?.();
    mapCtrl?.dispose();
  };
}
