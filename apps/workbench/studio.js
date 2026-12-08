import { brandMark, icon, statusGlyph } from './icons.js';
import { createLiveEngine } from './live-engine.js';
import { createGraphCanvas } from './graph-studio.js';
import { createSchemaGraph } from './schema-graph.js';
import { renderCommandCenter } from './command-center.js';

const PRIMARY_NAV_GROUPS = [
  {
    id: 'showcase',
    label: '产品实况与决策',
    pages: [
      { id: 'overview', label: '指挥总览', icon: 'overview', syntheticBtn: true },
      { id: 'graph', label: '关系与模拟', icon: 'graph' },
      { id: 'map', label: '地理空间地图', icon: 'map' },
      { id: 'objects', label: '对象探索', icon: 'objects' },
    ],
  },
  {
    id: 'modeling',
    label: '本体建模与治理',
    pages: [
      { id: 'model', label: '本体建模', icon: 'model' },
      { id: 'scenarios', label: '方案与审批', icon: 'scenarios' },
    ],
  },
];

const ADVANCED_NAV_PAGES = [
  { id: 'processes', label: '任务与 Machinery', icon: 'processes' },
  { id: 'sqlStudio', label: 'SQL Studio', icon: 'sqlStudio' },
  { id: 'solutionViews', label: '业务应用', icon: 'solutionViews' },
  { id: 'schedule', label: '排程 (Scheduling)', icon: 'schedule' },
  { id: 'rules', label: '规则与监测 (Automate)', icon: 'rules' },
  { id: 'published', label: '已发布流程', icon: 'published' },
  { id: 'functionInvocations', label: '函数调用日志', icon: 'functionInvocations' },
  { id: 'organizations', label: '组织与协作', icon: 'organizations' },
  { id: 'pipelines', label: '数据管道', icon: 'pipelines' },
  { id: 'governanceBundles', label: '变更与门禁', icon: 'governanceBundles' },
  { id: 'geometry', label: '三维模型 (Vulcan)', icon: 'geometry' },
];

const PAGE_TITLES = {
  overview: '指挥总览 · EIGOS Foundry',
  graph: '关系与模拟',
  objects: '对象探索',
  processes: '任务与 Machinery',
  model: '本体建模 · Ontology Manager',
  scenarios: '方案与审批',
  rules: '规则与监测',
  functionInvocations: '函数调用日志',
  published: '已发布流程',
  solutionViews: '业务应用',
  sqlStudio: 'SQL Studio',
  organizations: '组织与协作',
  pipelines: '数据管道',
  governanceBundles: '变更与门禁',
  schedule: '排程',
  map: '地理空间地图',
  geometry: '三维模型 (Vulcan)',
};

function relativeTime(iso) {
  if (!iso) return '—';
  const diff = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (Number.isNaN(diff)) return '—';
  if (diff < 5) return '刚刚';
  if (diff < 60) return `${diff} 秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return new Date(iso).toLocaleDateString('zh-CN');
}

function clockTime(iso) {
  if (!iso) return '--:--:--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

function formatPropertyReadable(rawVal, displayFn, propDef) {
  if (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal) && typeof rawVal.lat === 'number' && typeof rawVal.lng === 'number') {
    const ns = rawVal.lat >= 0 ? 'N' : 'S';
    const ew = rawVal.lng >= 0 ? 'E' : 'W';
    return `${Math.abs(rawVal.lat).toFixed(4)}°${ns}, ${Math.abs(rawVal.lng).toFixed(4)}°${ew}`;
  }
  return displayFn(rawVal, propDef);
}

function glyphKindForEvent(ev) {
  if (ev.tone === 'danger' || ev.tone === 'warning') return 'alert';
  if (ev.tone === 'success') return 'check';
  if (ev.state === 'submitted' || ev.state === 'pending') return 'ring';
  return 'dot';
}

export function initStudio(api) {
  if (window.__eigosStudioMounted) return window.__eigosStudio;
  window.__eigosStudioMounted = true;

  const { state, pages, element, button, select, field, empty, surface, notice, request, service, query, titleOf, displayProperty, relatedObjects, actionDialog, identityDialog, navigate, render } = api;

  let activeGraphController = null;
  let activeMapPulse = null;
  let streamFilter = 'all';
  let inspectorTab = 'stream';
  let inspectorEmpty = true;
  let rightDrawerOpen = window.innerWidth >= 1220;

  const live = createLiveEngine({
    getToken: () => state.token,
    getOntology: () => state.ontology || 'Eigos',
    getOrganization: () => state.organization || null,
  });

  // --- 1. Upgrade Shell Chrome (Obsidian Rail + Top Context Bar + Live Conduit + Right Bay) ---
  document.body.classList.add('wb-studio');
  if (rightDrawerOpen) document.body.classList.add('wb-inspector-open');

  const topbar = document.querySelector('.topbar');
  const workspace = document.querySelector('.workspace');
  const sidebar = document.querySelector('.sidebar');
  const navEl = sidebar?.querySelector('nav');
  const mainEl = document.querySelector('#main');

  // Re-compose Obsidian Left Rail header with continuous-loop EIGOS mark.
  const railBrand = document.createElement('div');
  railBrand.className = 'wb-rail-brand';
  const brandLink = document.createElement('a');
  brandLink.className = 'wb-rail-logo';
  brandLink.href = '/workbench/';
  brandLink.append(brandMark(), element('span', { class: 'wb-rail-wordmark' }, 'EIGOS'));
  const railVer = element('span', { class: 'wb-rail-ver', id: 'wb-rail-version' }, 'FOUNDRY');
  const mobileClose = document.createElement('button');
  mobileClose.type = 'button';
  mobileClose.className = 'wb-icon-btn wb-mobile-only';
  mobileClose.setAttribute('aria-label', '关闭导航');
  mobileClose.append(icon('close', 15));
  mobileClose.onclick = () => document.body.classList.remove('wb-mobile-nav-open');
  railBrand.append(brandLink, railVer, mobileClose);
  sidebar?.prepend(railBrand);

  // Organize navigation into 2 crisp executive groups (6 core pages) + 1 collapsed Advanced/Extension drawer.
  const navBadges = new Map();
  let advancedDrawerEl = null;
  let advancedToggleEl = null;
  let advancedCountPill = null;
  let advancedExpanded = false;

  const wireNavButton = (btn, item) => {
    btn.classList.add('wb-nav-btn');
    btn.replaceChildren(
      icon(item.icon, 15, 'wb-nav-icon'),
      element('span', { class: 'wb-nav-text' }, item.label),
    );
    const badge = element('span', { class: 'wb-nav-pill', hidden: true }, '');
    btn.append(badge);
    navBadges.set(item.id, badge);
    btn.addEventListener('click', () => {
      document.body.classList.remove('wb-mobile-nav-open');
      live.clearUnread(item.id);
      updateNavBadges();
    });
    return btn;
  };

  if (navEl) {
    const existingButtons = new Map();
    for (const btn of [...navEl.querySelectorAll('button[data-page]')]) {
      existingButtons.set(btn.dataset.page, btn);
    }
    const groupedFragment = document.createDocumentFragment();
    for (const group of PRIMARY_NAV_GROUPS) {
      const section = document.createElement('div');
      section.className = 'wb-nav-group';
      section.dataset.group = group.id;
      const caption = document.createElement('div');
      caption.className = 'wb-nav-group-label';
      caption.textContent = group.label;
      section.append(caption);

      for (const item of group.pages) {
        let btn = existingButtons.get(item.id);
        if (!btn && item.syntheticBtn) {
          btn = document.createElement('button');
          btn.type = 'button';
          btn.dataset.page = item.id;
          btn.onclick = () => window.navigate(item.id);
        }
        if (!btn) continue;
        existingButtons.delete(item.id);
        section.append(wireNavButton(btn, item));
      }
      if (section.children.length > 1) groupedFragment.append(section);
    }

    // Collapsible drawer for developer / domain-extension tools (hidden by default for clean external demos)
    const advWrap = document.createElement('div');
    advWrap.className = 'wb-nav-group wb-nav-advanced';
    advWrap.dataset.group = 'advanced';
    advancedToggleEl = document.createElement('button');
    advancedToggleEl.type = 'button';
    advancedToggleEl.className = 'wb-nav-adv-toggle';
    const advCaret = icon('chevronRight', 13, 'wb-adv-caret');
    advancedCountPill = element('span', { class: 'wb-nav-pill' }, '0');
    advancedToggleEl.append(advCaret, element('span', {}, '运营与开发扩展'), advancedCountPill);
    advancedDrawerEl = document.createElement('div');
    advancedDrawerEl.className = 'wb-nav-adv-list';
    advancedDrawerEl.hidden = true;

    advancedToggleEl.onclick = () => {
      advancedExpanded = !advancedExpanded;
      advancedDrawerEl.hidden = !advancedExpanded;
      advancedToggleEl.classList.toggle('is-open', advancedExpanded);
      advancedToggleEl.setAttribute('aria-expanded', String(advancedExpanded));
    };
    advancedToggleEl.setAttribute('aria-expanded', 'false');

    for (const item of ADVANCED_NAV_PAGES) {
      const btn = existingButtons.get(item.id);
      if (!btn) continue;
      existingButtons.delete(item.id);
      advancedDrawerEl.append(wireNavButton(btn, item));
    }
    for (const btn of existingButtons.values()) {
      btn.classList.add('wb-nav-btn');
      advancedDrawerEl.append(btn);
    }
    advWrap.append(advancedToggleEl, advancedDrawerEl);
    groupedFragment.append(advWrap);
    navEl.replaceChildren(groupedFragment);
  }

  // Build Context Topbar elements without breaking #connection, #connect, #account, #logout.
  const mobileMenuBtn = document.createElement('button');
  mobileMenuBtn.type = 'button';
  mobileMenuBtn.className = 'wb-icon-btn wb-mobile-only';
  mobileMenuBtn.setAttribute('aria-label', '打开导航');
  mobileMenuBtn.append(icon('menu', 16));
  mobileMenuBtn.onclick = () => document.body.classList.toggle('wb-mobile-nav-open');

  const topTitle = element('span', { class: 'wb-top-title', id: 'wb-top-title' }, 'Ontology 工作台');
  const livePill = document.createElement('span');
  livePill.className = 'wb-live-pill is-offline';
  livePill.id = 'wb-live-pill';
  livePill.append(element('span', { class: 'wb-live-dot' }), element('span', { class: 'wb-live-text' }, '未连接'));

  const commitChip = element('span', { class: 'wb-ctx-chip wb-mono', id: 'wb-commit-chip', hidden: true }, 'COMMIT #0');

  const scenarioChip = document.createElement('span');
  scenarioChip.className = 'wb-ctx-chip wb-scenario-chip';
  scenarioChip.id = 'wb-scenario-chip';
  const scenarioText = element('span', { class: 'wb-scenario-label' }, '正式数据');
  const scenarioExit = document.createElement('button');
  scenarioExit.type = 'button';
  scenarioExit.className = 'wb-chip-clear';
  scenarioExit.textContent = '退出';
  scenarioExit.hidden = true;
  scenarioExit.onclick = () => {
    state.scenario = null;
    syncChrome();
    notice('已切回正式数据视图');
    void render();
  };
  scenarioChip.append(scenarioText, scenarioExit);

  const toggleInspectorBtn = document.createElement('button');
  toggleInspectorBtn.type = 'button';
  toggleInspectorBtn.className = 'wb-stream-toggle';
  toggleInspectorBtn.id = 'wb-stream-toggle';
  const toggleUnread = element('span', { class: 'wb-toggle-count', hidden: true }, '0');
  toggleInspectorBtn.append(icon('stream', 14), element('span', {}, '实时流'), toggleUnread);
  toggleInspectorBtn.onclick = () => {
    rightDrawerOpen = !rightDrawerOpen;
    document.body.classList.toggle('wb-inspector-open', rightDrawerOpen);
    toggleInspectorBtn.setAttribute('aria-expanded', String(rightDrawerOpen));
  };
  toggleInspectorBtn.setAttribute('aria-expanded', String(rightDrawerOpen));

  if (topbar) {
    const conn = document.querySelector('#connection');
    const connectBtn = document.querySelector('#connect');
    const accountBtn = document.querySelector('#account');
    const logoutBtn = document.querySelector('#logout');
    connectBtn?.classList.add('primary');
    topbar.replaceChildren(
      mobileMenuBtn,
      topTitle,
      livePill,
      commitChip,
      scenarioChip,
      element('span', { class: 'spacer' }),
      conn,
      toggleInspectorBtn,
      connectBtn,
      accountBtn,
      logoutBtn,
    );
  }

  // Build Continuous Live Ingestion Conduit Strip right below the topbar.
  const conduit = document.createElement('div');
  conduit.className = 'wb-conduit';
  conduit.id = 'wb-conduit';
  const conduitLabel = element('span', { class: 'wb-conduit-label' }, icon('pulse', 13), '实时接入光轨');
  const conduitTrack = document.createElement('div');
  conduitTrack.className = 'wb-conduit-track';
  const conduitWave = document.createElement('div');
  conduitWave.className = 'wb-conduit-wave';
  conduitTrack.append(conduitWave);
  const conduitLatest = document.createElement('button');
  conduitLatest.type = 'button';
  conduitLatest.className = 'wb-conduit-latest';
  conduitLatest.textContent = '连接账户后自动开启 MCP / A2A / PA 实时流';
  const demoBtn = document.createElement('button');
  demoBtn.type = 'button';
  demoBtn.className = 'wb-conduit-demo';
  demoBtn.textContent = '演示实时接入';
  demoBtn.title = '发送一组明确标注的合成信号，预览实时接入与图谱脉冲动画';
  demoBtn.onclick = () => {
    live.triggerDemoPulse(state.model?.objectTypes ?? []);
    if (!rightDrawerOpen) {
      rightDrawerOpen = true;
      document.body.classList.add('wb-inspector-open');
    }
    switchInspectorTab('stream');
  };
  conduit.append(conduitLabel, conduitTrack, conduitLatest, demoBtn);

  // Build Center + Right-Hand Docked Live Stream & Inspector Bay.
  const centerColumn = document.createElement('div');
  centerColumn.className = 'wb-center-col';
  if (workspace && mainEl) {
    centerColumn.append(topbar, conduit, mainEl);
    workspace.prepend(sidebar);
    workspace.append(centerColumn);
  }

  const rightBay = document.createElement('aside');
  rightBay.className = 'wb-right-bay';
  rightBay.setAttribute('aria-label', '实时接入流与检查器');

  const bayHeader = document.createElement('div');
  bayHeader.className = 'wb-bay-tabs';
  const tabStreamBtn = document.createElement('button');
  tabStreamBtn.type = 'button';
  tabStreamBtn.className = 'wb-bay-tab active';
  const streamCountEl = element('span', { class: 'wb-tab-count' }, '0');
  tabStreamBtn.append(icon('stream', 14), element('span', {}, '实时接入'), streamCountEl);

  const tabInspectBtn = document.createElement('button');
  tabInspectBtn.type = 'button';
  tabInspectBtn.className = 'wb-bay-tab';
  tabInspectBtn.append(icon('inspect', 14), element('span', {}, '节点检查器'));

  const bayCloseBtn = document.createElement('button');
  bayCloseBtn.type = 'button';
  bayCloseBtn.className = 'wb-icon-btn wb-bay-close';
  bayCloseBtn.setAttribute('aria-label', '收起侧栏');
  bayCloseBtn.append(icon('close', 14));
  bayCloseBtn.onclick = () => {
    rightDrawerOpen = false;
    document.body.classList.remove('wb-inspector-open');
    toggleInspectorBtn.setAttribute('aria-expanded', 'false');
  };
  bayHeader.append(tabStreamBtn, tabInspectBtn, bayCloseBtn);

  const streamPane = document.createElement('div');
  streamPane.className = 'wb-bay-pane';

  const streamFilterBar = document.createElement('div');
  streamFilterBar.className = 'wb-stream-filters';
  const filters = [
    ['all', '全部'],
    ['message', '消息/PA'],
    ['data', '数据写入'],
    ['attention', '待处理'],
  ];
  const filterButtons = new Map();
  for (const [key, label] of filters) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wb-filter-pill' + (key === 'all' ? ' active' : '');
    btn.textContent = label;
    btn.onclick = () => {
      streamFilter = key;
      for (const [k, b] of filterButtons) b.classList.toggle('active', k === key);
      renderStreamList();
    };
    filterButtons.set(key, btn);
    streamFilterBar.append(btn);
  }

  const streamList = document.createElement('div');
  streamList.className = 'wb-stream-list';
  streamList.setAttribute('aria-live', 'polite');

  const streamFooter = document.createElement('div');
  streamFooter.className = 'wb-bay-footer';
  const locateBtn = document.createElement('button');
  locateBtn.type = 'button';
  locateBtn.className = 'primary';
  locateBtn.textContent = '定位最新节点';
  locateBtn.onclick = () => {
    const latest = live.state.lastArrival ?? live.state.events[0];
    if (latest) {
      inspectEventInBay(latest);
      if (state.page === 'graph' && activeGraphController) {
        activeGraphController.pulseArrival(latest.objectTypes ?? []);
        activeGraphController.fitToView();
      }
    } else if (state.page === 'graph' && activeGraphController) {
      activeGraphController.fitToView();
    } else {
      notice('暂无已到达的实时事件');
    }
  };
  const pauseBtn = document.createElement('button');
  pauseBtn.type = 'button';
  pauseBtn.textContent = '暂停流';
  pauseBtn.onclick = () => {
    const paused = live.togglePause();
    pauseBtn.textContent = paused ? '恢复流' : '暂停流';
    pauseBtn.classList.toggle('is-paused', paused);
  };
  streamFooter.append(locateBtn, pauseBtn);

  streamPane.append(streamFilterBar, streamList, streamFooter);

  const inspectorPane = document.createElement('div');
  inspectorPane.className = 'wb-bay-pane wb-inspector-pane';
  inspectorPane.hidden = true;
  inspectorPane.append(
    element(
      'div',
      { class: 'wb-bay-empty' },
      icon('inspect', 24, 'wb-empty-icon'),
      element('strong', {}, '选择任意对象或节点'),
      element('p', {}, '点击图谱节点、地图地点或实时接入事件，即可在此查看属性、关联与快捷操作，无需弹出窗口打断当前画布。'),
    ),
  );

  rightBay.append(bayHeader, streamPane, inspectorPane);
  workspace?.append(rightBay);

  // Mobile backdrop for closing drawers.
  const backdrop = document.createElement('div');
  backdrop.className = 'wb-mobile-backdrop';
  backdrop.onclick = () => {
    document.body.classList.remove('wb-mobile-nav-open');
    if (window.innerWidth < 1220) {
      rightDrawerOpen = false;
      document.body.classList.remove('wb-inspector-open');
    }
  };
  document.body.append(backdrop);

  function switchInspectorTab(tab) {
    inspectorTab = tab;
    tabStreamBtn.classList.toggle('active', tab === 'stream');
    tabInspectBtn.classList.toggle('active', tab === 'inspect');
    streamPane.hidden = tab !== 'stream';
    inspectorPane.hidden = tab !== 'inspect';
  }
  tabStreamBtn.onclick = () => switchInspectorTab('stream');
  tabInspectBtn.onclick = () => switchInspectorTab('inspect');

  // --- 2. Docked Object / Event Inspector (Replaces Modal-on-Modal Context Loss) ---
  async function inspectObjectInBay(object) {
    if (!object?.ref) return;
    inspectorEmpty = false;
    if (!rightDrawerOpen && window.innerWidth >= 1024) {
      rightDrawerOpen = true;
      document.body.classList.add('wb-inspector-open');
    }
    switchInspectorTab('inspect');

    const typeDef = state.model?.objectTypes?.find((t) => t.apiName === object.ref.type);
    const title = titleOf(object);

    const header = element(
      'div',
      { class: 'wb-ins-head' },
      element(
        'div',
        { class: 'wb-ins-type-row' },
        statusGlyph('info', 'dot'),
        element('span', { class: 'wb-mono' }, object.ref.type),
        element('span', { class: 'wb-ins-rev wb-mono' }, `rev ${object.revision ?? '—'}`),
      ),
      element('h3', { class: 'wb-ins-title' }, title),
      element('div', { class: 'wb-ins-id wb-mono' }, object.ref.id),
    );

    const actions = element(
      'div',
      { class: 'wb-ins-actions' },
      button('执行操作', () => actionDialog(object), 'primary'),
      button(state.page === 'graph' ? '以此为中心外扩' : '图谱展开', () => {
        state.graphRoot = object.ref;
        navigate('graph');
      }),
      button('查看本体 Schema', () => {
        state.modelFocusType = object.ref.type;
        navigate('model');
      }),
      button('编辑历史', async () => {
        const history = await service('edit_history', { object: object.ref });
        api.modal(
          `${title} · 编辑历史`,
          history.items.length
            ? api.table(
                ['操作', '时间', '修改后'],
                history.items.map((item) => [item.operation, new Date(item.at).toLocaleString('zh-CN'), api.stringify(item.after)]),
              )
            : empty('没有可见的编辑记录。'),
        );
      }),
      button('来源身份', () => identityDialog(object)),
    );

    const propsList = document.createElement('dl');
    propsList.className = 'wb-ins-props';
    const renderProps = (propKeys) => {
      propsList.replaceChildren();
      for (const key of propKeys) {
        if (typeDef && !typeDef.properties[key]) continue;
        const val = formatPropertyReadable(object.properties?.[key], displayProperty, typeDef?.properties?.[key]);
        propsList.append(
          element(
            'div',
            { class: 'wb-ins-prop' },
            element('dt', {}, key),
            element('dd', {}, val),
          ),
        );
      }
    };

    const linksWrap = document.createElement('div');
    linksWrap.className = 'wb-ins-links';
    const renderLinks = (linkList) => {
      linksWrap.replaceChildren();
      if (!linkList.length) return;
      linksWrap.append(element('h4', { class: 'wb-ins-subhead' }, `关联关系 (${linkList.length})`));
      const btnRow = element('div', { class: 'wb-ins-link-row' });
      const linkResultBox = element('div', { class: 'wb-ins-link-results' });
      for (const link of linkList) {
        btnRow.append(
          button(link, async () => {
            const related = await relatedObjects(object.ref, link);
            linkResultBox.replaceChildren(
              related.items.length
                ? element(
                    'div',
                    { class: 'wb-mini-list' },
                    ...related.items.slice(0, 12).map((item) =>
                      button(`${titleOf(item)} · ${item.ref.type}`, () => inspectObjectInBay(item), 'wb-mini-item'),
                    ),
                  )
                : element('p', { class: 'subtle' }, '没有可见的关联对象。'),
            );
          }),
        );
      }
      linksWrap.append(btnRow, linkResultBox);
    };

    // Paint synchronously immediately with schema properties so the inspector never flashes empty
    inspectorPane.dataset.mode = 'object';
    const scrollBox = element('div', { class: 'wb-ins-scroll' }, header, actions, propsList, linksWrap);
    renderProps(Object.keys(typeDef?.properties ?? object.properties ?? {}));
    inspectorPane.replaceChildren(scrollBox);

    try {
      const view = await service('object_view', { type: object.ref.type });
      if (!scrollBox.isConnected) return;
      if (view.properties?.length) renderProps(view.properties);
      renderLinks(view.links ?? []);
    } catch {
      // Keep synchronous fallback properties when custom object_view is unavailable.
    }
  }

  function inspectEventInBay(ev) {
    inspectorEmpty = false;
    switchInspectorTab('inspect');
    const jumpBtn = ev.targetPage
      ? button(
          `前往 ${PAGE_TITLES[ev.targetPage] ?? ev.targetPage}`,
          () => {
            if (ev.targetPage === 'objects' && ev.objectTypes?.[0]) state.type = ev.objectTypes[0];
            navigate(ev.targetPage);
          },
          'primary',
        )
      : null;

    inspectorPane.replaceChildren(
      element(
        'div',
        { class: 'wb-ins-scroll' },
        element(
          'div',
          { class: 'wb-ins-head' },
          element(
            'div',
            { class: 'wb-ins-type-row' },
            statusGlyph(ev.tone, glyphKindForEvent(ev)),
            element('span', { class: 'wb-mono' }, ev.channel),
            ev.synthetic ? element('span', { class: 'wb-tag-synth' }, '合成演示') : null,
            element('span', { class: 'wb-ins-rev wb-mono' }, clockTime(ev.timestamp)),
          ),
          element('h3', { class: 'wb-ins-title' }, ev.title),
          element('p', { class: 'wb-ins-desc' }, ev.detail),
        ),
        jumpBtn ? element('div', { class: 'wb-ins-actions' }, jumpBtn) : null,
        element(
          'dl',
          { class: 'wb-ins-props' },
          element('div', { class: 'wb-ins-prop' }, element('dt', {}, '事件类型'), element('dd', { class: 'wb-mono' }, ev.kind)),
          element('div', { class: 'wb-ins-prop' }, element('dt', {}, '到达时间'), element('dd', { class: 'wb-mono' }, new Date(ev.timestamp).toLocaleString('zh-CN'))),
          ev.targetId ? element('div', { class: 'wb-ins-prop' }, element('dt', {}, '关联 ID'), element('dd', { class: 'wb-mono' }, ev.targetId)) : null,
          ev.objectTypes?.length
            ? element('div', { class: 'wb-ins-prop' }, element('dt', {}, '受影响类型'), element('dd', { class: 'wb-mono' }, ev.objectTypes.join(', ')))
            : null,
        ),
      ),
    );
  }

  // --- 3. Live Conduit & Stream Rendering + Real-Time Arrival Animations ---
  function shootConduitPacket(tone = 'info') {
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) return;
    const pkt = document.createElement('span');
    pkt.className = `wb-conduit-packet tone-${tone}`;
    conduitTrack.append(pkt);
    setTimeout(() => pkt.remove(), 1100);
  }

  function filteredEvents() {
    return live.state.events.filter((ev) => {
      if (streamFilter === 'all') return true;
      if (streamFilter === 'message') return ev.kind === 'task' || ev.kind === 'pa' || ev.kind === 'workflow';
      if (streamFilter === 'data') return ev.kind === 'action' || ev.kind === 'commit';
      if (streamFilter === 'attention') return ev.tone === 'warning' || ev.tone === 'danger' || ev.kind === 'pa' || ev.kind === 'review';
      return true;
    });
  }

  function renderStreamList() {
    const list = filteredEvents();
    streamCountEl.textContent = String(live.state.events.length);
    const totalUnread = Object.values(live.state.unreadByPage).reduce((a, b) => a + b, 0);
    toggleUnread.hidden = totalUnread === 0;
    toggleUnread.textContent = String(totalUnread);

    if (!list.length) {
      streamList.replaceChildren(
        element(
          'div',
          { class: 'wb-bay-empty' },
          icon('stream', 22, 'wb-empty-icon'),
          element('strong', {}, state.token ? '实时流已就绪，等待新消息' : '未连接实时流'),
          element(
            'p',
            {},
            state.token
              ? '当 MCP / A2A 任务、PA 请求或本体 Action 数据写入到达时，将自动脉冲并即时显示于此。'
              : '连接账户后自动订阅当前本体的实时事件与变更提交。',
          ),
        ),
      );
      return;
    }

    const frag = document.createDocumentFragment();
    for (const ev of list.slice(0, 35)) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = `wb-ev-card tone-${ev.tone}` + (ev.fresh ? ' is-arrival' : '');
      const glyphCell = element('span', { class: 'wb-ev-glyph-cell' }, statusGlyph(ev.tone, glyphKindForEvent(ev)));
      const head = element(
        'span',
        { class: 'wb-ev-meta-row' },
        element('span', { class: 'wb-ev-channel wb-mono' }, ev.channel),
        ev.synthetic ? element('span', { class: 'wb-tag-synth' }, '合成') : null,
        element('span', { class: 'wb-ev-time wb-mono' }, clockTime(ev.timestamp)),
      );
      const body = element(
        'span',
        { class: 'wb-ev-body' },
        head,
        element('span', { class: 'wb-ev-title' }, ev.title),
        element('span', { class: 'wb-ev-detail' }, ev.detail),
      );
      card.append(glyphCell, body);
      card.onclick = () => inspectEventInBay(ev);
      frag.append(card);
    }
    streamList.replaceChildren(frag);
  }

  function updateNavBadges() {
    for (const [pageId, badge] of navBadges.entries()) {
      const unread = live.state.unreadByPage[pageId] ?? 0;
      const counts = live.state.counts;
      let text = '';
      let isAlert = false;
      if (unread > 0) {
        text = `+${unread}`;
        isAlert = true;
      } else if (pageId === 'processes' && counts.paWaiting > 0) {
        text = String(counts.paWaiting);
        isAlert = true;
      } else if (pageId === 'scenarios' && counts.pendingReviews > 0) {
        text = String(counts.pendingReviews);
        isAlert = true;
      } else if (pageId === 'model' && state.model?.objectTypes?.length) {
        text = String(state.model.objectTypes.length);
      }
      badge.textContent = text;
      badge.hidden = !text;
      badge.classList.toggle('is-alert', isAlert);
    }
  }

  function syncChrome() {
    topTitle.textContent = PAGE_TITLES[state.page] ?? 'Ontology 工作台';
    if (state.membership?.version) {
      railVer.textContent = `v${state.membership.version}`;
    }

    // Live connection pill state.
    livePill.className = 'wb-live-pill is-' + live.state.status;
    const statusText =
      live.state.status === 'connected'
        ? live.state.paused
          ? '实时流已暂停'
          : 'LIVE 实时接入'
        : live.state.status === 'connecting'
          ? '正在接入实时流'
          : '未连接';
    livePill.querySelector('.wb-live-text').textContent = statusText;

    // Commit chip.
    commitChip.hidden = !state.token;
    commitChip.textContent = `COMMIT #${Number(live.state.commit || 0).toLocaleString('en-US')}`;

    // Scenario isolation chip.
    if (state.scenario) {
      scenarioChip.classList.add('is-scenario');
      scenarioText.textContent = `隔离方案 · ${state.scenario.slice(0, 8)}`;
      scenarioExit.hidden = false;
    } else {
      scenarioChip.classList.remove('is-scenario');
      scenarioText.textContent = '视图：正式数据';
      scenarioExit.hidden = true;
    }

    // Latest arrival in conduit.
    if (live.state.lastArrival) {
      const ev = live.state.lastArrival;
      conduitLatest.replaceChildren(
        statusGlyph(ev.tone, glyphKindForEvent(ev)),
        element('span', { class: 'wb-conduit-summary' }, `${ev.title} · ${relativeTime(ev.timestamp)}`),
      );
      conduitLatest.onclick = () => {
        if (!rightDrawerOpen) {
          rightDrawerOpen = true;
          document.body.classList.add('wb-inspector-open');
        }
        inspectEventInBay(ev);
      };
    }

    // Hide empty groups for restricted member roles; auto-expand advanced drawer if active page lives inside it or no primary group is visible.
    let visiblePrimaryGroups = 0;
    for (const grp of document.querySelectorAll('.wb-nav-group')) {
      const visibleCount = [...grp.querySelectorAll('button[data-page]')].filter((b) => !b.hidden).length;
      grp.hidden = visibleCount === 0;
      if (grp.dataset.group === 'advanced' && advancedCountPill) {
        advancedCountPill.textContent = String(visibleCount);
        advancedCountPill.hidden = visibleCount === 0;
      } else if (visibleCount > 0) {
        visiblePrimaryGroups += 1;
      }
    }
    const activeInAdvanced = Boolean(
      advancedDrawerEl && [...advancedDrawerEl.querySelectorAll('button[data-page]')].some((b) => b.dataset.page === state.page),
    );
    if (advancedDrawerEl && (activeInAdvanced || visiblePrimaryGroups === 0)) {
      advancedExpanded = true;
      advancedDrawerEl.hidden = false;
      advancedToggleEl?.classList.add('is-open');
      advancedToggleEl?.setAttribute('aria-expanded', 'true');
    }
    updateNavBadges();
  }

  live.subscribe((msg) => {
    if (msg.type === 'arrival') {
      const lead = msg.items?.[0];
      shootConduitPacket(lead?.tone ?? (msg.commitAdvanced ? 'success' : 'info'));
      if (msg.commitAdvanced) {
        commitChip.classList.remove('is-tick');
        void commitChip.offsetWidth;
        commitChip.classList.add('is-tick');
      }
      const touchedTypes = [
        ...(msg.commitChanges?.types ?? []),
        ...(msg.items ?? []).flatMap((i) => i.objectTypes ?? []),
      ];
      if ((state.page === 'graph' || state.page === 'overview') && activeGraphController) {
        activeGraphController.pulseArrival(touchedTypes);
      }
      if ((state.page === 'map' || state.page === 'overview') && activeMapPulse) {
        activeMapPulse(touchedTypes);
      }
      // Show subtle non-intrusive live banner on Objects or Processes when real data arrives.
      if (!msg.synthetic && (msg.commitAdvanced || msg.items?.length)) {
        const host = document.querySelector('#wb-live-refresh-slot');
        if (host) {
          host.replaceChildren(
            element(
              'div',
              { class: 'wb-inline-arrival' },
              statusGlyph('success', 'check'),
              element('span', {}, `收到实时更新（${lead?.title ?? `Commit #${live.state.commit}`}）`),
              button('立即刷新视图', () => render(), 'wb-inline-btn'),
            ),
          );
        }
      }
      renderStreamList();
      syncChrome();
    } else if (msg.type === 'snapshot' || msg.type === 'status' || msg.type === 'pause' || msg.type === 'unread') {
      renderStreamList();
      syncChrome();
    }
  });

  // --- 4. Upgrade Welcome Screen (Pre-connect state) ---
  function enhanceWelcome() {
    const welcome = mainEl?.querySelector('.welcome');
    if (!welcome) return;
    const connectTrigger = welcome.querySelector('#welcome-connect');
    const card = element(
      'section',
      { class: 'wb-welcome-stage' },
      element(
        'div',
        { class: 'wb-welcome-hero' },
        element('h1', {}, 'EIGOS 本体执行与实时观测工作台'),
        element('p', {}, '连接已授权账户后，在统一工作区查看业务对象、分层关系图谱与 Scenario 隔离方案，并实时接收 MCP、A2A、PA 与数据提交的动态更新。'),
        element('div', { class: 'wb-welcome-cta' }, connectTrigger),
      ),
      element(
        'div',
        { class: 'wb-welcome-list' },
        element(
          'div',
          { class: 'wb-welcome-row' },
          element('strong', {}, '分层关系图谱'),
          element('span', {}, '支持分层流向与关联环图切换、缩放平移、对象类型图例筛选，单击节点直接在右侧检查器展开属性与关系。'),
        ),
        element(
          'div',
          { class: 'wb-welcome-row' },
          element('strong', {}, '实时接入与脉冲反馈'),
          element('span', {}, '新消息任务、PA 确认请求与本体 Action 写入通过实时流即时抵达光轨、侧栏事件流与图谱节点高亮。'),
        ),
        element(
          'div',
          { class: 'wb-welcome-row' },
          element('strong', {}, 'Scenario 与流程分析'),
          element('span', {}, '全局隔离态提示、并排方案比较、分标签 Machinery 瓶颈分析，以及联动排程、地图与三维模型。'),
        ),
      ),
    );
    mainEl.replaceChildren(card);
  }
  enhanceWelcome();

  // --- 5A. Register Palantir Workshop-Style Synchronized Command Center (`pages.overview`) ---
  let disposeOverview = null;
  pages.overview = async function renderStudioOverview() {
    disposeOverview?.();
    disposeOverview = null;
    activeGraphController = null;
    activeMapPulse = null;
    mainEl.classList.remove('wb-graph-main');
    if (!state.model?.objectTypes?.length) {
      mainEl.replaceChildren(api.heading('指挥总览'), empty('连接已授权本体后显示实时态势与联动关系网。'));
      return;
    }
    disposeOverview = await renderCommandCenter(mainEl, api, {
      live,
      inspectObject: inspectObjectInBay,
      onRegisterControllers: ({ graph, mapPulse }) => {
        activeGraphController = graph;
        activeMapPulse = mapPulse;
      },
    });
  };

  // --- 5B. Upgrade Graph Page (`pages.graph`) ---
  let graphLayoutMode = 'layered';
  pages.graph = async function renderStudioGraph() {
    activeGraphController = null;
    if (!state.model?.objectTypes?.length) {
      mainEl.replaceChildren(api.heading('关系与模拟'), empty('当前本体没有可见的对象类型。'));
      return;
    }
    const typeSelect = select(
      state.model.objectTypes.map((type) => [type.apiName, `${type.displayName} (${type.apiName})`]),
      state.graphRoot?.type ?? state.model.objectTypes[0]?.apiName,
    );
    const idInput = element('input', { value: state.graphRoot?.id ?? '', placeholder: '起始对象 ID（留空自动加载首个）' });
    const depthSelect = select(
      [
        ['1', '深度 1'],
        ['2', '深度 2'],
        ['3', '深度 3'],
      ],
      '2',
    );
    const searchInput = element('input', { type: 'search', placeholder: '筛查图内节点名称或 ID…', class: 'wb-graph-search' });
    const modeLayered = document.createElement('button');
    modeLayered.type = 'button';
    modeLayered.className = 'wb-seg-btn' + (graphLayoutMode === 'layered' ? ' active' : '');
    modeLayered.textContent = '分层流向';
    const modeRadial = document.createElement('button');
    modeRadial.type = 'button';
    modeRadial.className = 'wb-seg-btn' + (graphLayoutMode === 'radial' ? ' active' : '');
    modeRadial.textContent = '关联环图';

    const hiddenTypes = new Set();
    const diagramHost = element('div', { class: 'wb-graph-host' });
    const legendBar = element('div', { class: 'wb-graph-legend' });
    const telemetryBar = element('div', { class: 'wb-telemetry-strip' });
    let currentGraph = null;

    function renderTelemetry(graphData) {
      const nodeCount = graphData?.nodes?.length ?? 0;
      const edgeCount = graphData?.edges?.length ?? 0;
      const typeCount = new Set((graphData?.nodes ?? []).map((n) => n.ref.type)).size;
      const activeTasks = live.state.counts.activeTasks;
      const pendingReviews = live.state.counts.pendingReviews;
      telemetryBar.replaceChildren(
        element('div', { class: 'wb-tele-item' }, element('span', { class: 'wb-tele-label' }, '可见节点'), element('strong', { class: 'wb-mono' }, String(nodeCount))),
        element('div', { class: 'wb-tele-item' }, element('span', { class: 'wb-tele-label' }, '关系连线'), element('strong', { class: 'wb-mono' }, String(edgeCount))),
        element('div', { class: 'wb-tele-item' }, element('span', { class: 'wb-tele-label' }, '对象类型'), element('strong', { class: 'wb-mono' }, String(typeCount))),
        element(
          'div',
          { class: 'wb-tele-item' + (live.state.counts.paWaiting > 0 ? ' is-warn' : '') },
          element('span', { class: 'wb-tele-label' }, '活跃任务'),
          element('strong', { class: 'wb-mono' }, String(activeTasks)),
        ),
        element(
          'div',
          { class: 'wb-tele-item' + (pendingReviews > 0 ? ' is-warn' : '') },
          element('span', { class: 'wb-tele-label' }, '待审阅'),
          element('strong', { class: 'wb-mono' }, String(pendingReviews)),
        ),
      );
    }

    function paintGraph() {
      if (!currentGraph) return;
      renderTelemetry(currentGraph);
      activeGraphController = createGraphCanvas(diagramHost, {
        graph: currentGraph,
        rootRef: state.graphRoot,
        titleOf,
        mode: graphLayoutMode,
        searchTerm: searchInput.value,
        hiddenTypes,
        onSelectNode: (obj) => {
          void inspectObjectInBay(obj);
        },
        onExpandNode: (ref) => {
          state.graphRoot = ref;
          typeSelect.value = ref.type;
          idInput.value = ref.id;
          void loadGraph();
        },
      });

      const allTypes = activeGraphController.allTypes;
      legendBar.replaceChildren(
        element('span', { class: 'wb-legend-hint' }, '单击查看详情 · 双击以节点为中心展开 · 滚轮缩放'),
        element('span', { class: 'spacer' }),
        ...allTypes.map((t) => {
          const pill = document.createElement('button');
          pill.type = 'button';
          pill.className = 'wb-legend-pill' + (hiddenTypes.has(t) ? ' is-off' : '');
          const dot = element('span', { class: 'wb-gnode-dot' });
          dot.style.background = activeGraphController.typeColor(t);
          pill.append(dot, document.createTextNode(t));
          pill.onclick = () => {
            if (hiddenTypes.has(t)) hiddenTypes.delete(t);
            else hiddenTypes.add(t);
            paintGraph();
          };
          return pill;
        }),
      );
    }

    async function loadGraph() {
      if (!idInput.value.trim()) {
        const page = await query({ type: typeSelect.value, limit: 1 });
        if (!page.items.length) {
          currentGraph = { nodes: [], edges: [] };
          renderTelemetry(currentGraph);
          diagramHost.replaceChildren(empty(`类型 ${typeSelect.value} 暂无可读取的对象。`));
          return;
        }
        idInput.value = page.items[0].ref.id;
      }
      state.graphRoot = { type: typeSelect.value, id: idInput.value.trim() };
      currentGraph = await service('explore_graph', {
        object: state.graphRoot,
        depth: Number(depthSelect.value),
        ...(state.scenario ? { scenarioId: state.scenario } : {}),
      });
      paintGraph();
    }

    modeLayered.onclick = () => {
      graphLayoutMode = 'layered';
      modeLayered.classList.add('active');
      modeRadial.classList.remove('active');
      paintGraph();
    };
    modeRadial.onclick = () => {
      graphLayoutMode = 'radial';
      modeRadial.classList.add('active');
      modeLayered.classList.remove('active');
      paintGraph();
    };
    searchInput.oninput = () => paintGraph();
    typeSelect.onchange = () => {
      idInput.value = '';
      void loadGraph();
    };
    depthSelect.onchange = () => void loadGraph();

    const compareButton = button('比较计算', () => {
      const functions = state.model.functionTypes.filter((fn) => !fn.edits && !fn.source);
      if (!functions.length) throw new Error('没有可用于比较的对象计算函数');
      const picker = select(functions.map((fn) => fn.apiName), functions[0].apiName);
      const holder = element('div');
      const redraw = () => {
        const fn = functions.find((f) => f.apiName === picker.value);
        const form = api.jsonSchemaForm(fn.parameters);
        holder.replaceChildren(
          form.node,
          button(
            '计算正式与方案结果',
            async () => {
              const input = form.read();
              const liveRes = await request('/ontology/functions', { ontology: state.ontology, function: fn.apiName, input });
              const proposed = state.scenario
                ? await request('/ontology/functions', { ontology: state.ontology, function: fn.apiName, input, scenarioId: state.scenario })
                : null;
              api.modal(
                '计算比较',
                element(
                  'div',
                  { class: 'two' },
                  surface(element('div', { class: 'detail' }, element('h3', {}, '正式数据'), element('pre', { class: 'code' }, JSON.stringify(liveRes, null, 2)))),
                  surface(element('div', { class: 'detail' }, element('h3', {}, '当前方案'), element('pre', { class: 'code' }, proposed === null ? '请先创建方案' : JSON.stringify(proposed, null, 2)))),
                ),
              );
            },
            'primary',
          ),
        );
      };
      picker.onchange = redraw;
      redraw();
      api.modal('选择模拟函数', element('div', {}, picker, holder));
    });

    mainEl.classList.add('wb-graph-main');
    const graphSurface = surface(diagramHost, legendBar);
    graphSurface.classList.add('wb-graph-surface');

    mainEl.replaceChildren(
      telemetryBar,
      element(
        'div',
        { class: 'wb-graph-toolbar' },
        typeSelect,
        idInput,
        depthSelect,
        button('展开', loadGraph, 'primary'),
        element('div', { class: 'wb-seg-group' }, modeLayered, modeRadial),
        searchInput,
        button('模拟方案', async () => {
          const created = await request('/ontology/scenarios', {
            ontology: state.ontology,
            requestId: crypto.randomUUID(),
            name: '图谱模拟 ' + new Date().toLocaleTimeString('zh-CN'),
          });
          state.scenario = created.id;
          syncChrome();
          notice('模拟方案已创建，当前进入隔离方案视图');
        }),
        compareButton,
        button('执行操作', () => actionDialog({ ref: state.graphRoot }), 'primary'),
      ),
      graphSurface,
    );

    await loadGraph();
  };

  // --- 6. Wrap Core Pages to Organize Cluttered Screens Cleanly ---
  const origProcesses = pages.processes;
  pages.processes = async function renderStudioProcesses(reviewPage = 1) {
    await origProcesses(reviewPage);
    enhanceProcessesPage();
  };

  function enhanceProcessesPage() {
    const refreshSlot = element('div', { id: 'wb-live-refresh-slot' });
    const headingNode = mainEl.querySelector('.page-heading');
    if (!headingNode) return;

    const children = [...mainEl.children].filter((el) => el !== headingNode);
    const machinerySection = children[0];
    const reviewsSection = children[1];
    const tasksSurface = children[2];
    const autoSection = children[3];
    if (!machinerySection || !tasksSurface || !autoSection) return;

    const taskRows = tasksSurface.querySelectorAll('tbody tr').length;
    const reviewRows = reviewsSection?.querySelectorAll('tbody tr').length ?? 0;
    const autoRows = autoSection.querySelectorAll('tbody tr').length;

    const telemetry = element(
      'div',
      { class: 'wb-telemetry-strip' },
      element('div', { class: 'wb-tele-item' }, element('span', { class: 'wb-tele-label' }, '任务记录'), element('strong', { class: 'wb-mono' }, String(taskRows))),
      element('div', { class: 'wb-tele-item' + (live.state.counts.paWaiting > 0 ? ' is-warn' : '') }, element('span', { class: 'wb-tele-label' }, '待 PA 回传'), element('strong', { class: 'wb-mono' }, String(live.state.counts.paWaiting))),
      element('div', { class: 'wb-tele-item' + (reviewRows > 0 ? ' is-warn' : '') }, element('span', { class: 'wb-tele-label' }, '待审阅方案'), element('strong', { class: 'wb-mono' }, String(reviewRows))),
      element('div', { class: 'wb-tele-item' }, element('span', { class: 'wb-tele-label' }, '自动化执行'), element('strong', { class: 'wb-mono' }, String(autoRows))),
    );

    const tabsBar = element('div', { class: 'wb-subtabs' });
    const panes = [
      { id: 'tasks', label: `任务队列 (${taskRows})`, node: tasksSurface },
      { id: 'reviews', label: `受邀审阅 (${reviewRows})`, node: reviewsSection },
      { id: 'auto', label: `自动化执行 (${autoRows})`, node: autoSection },
      { id: 'machinery', label: 'Machinery 流程分析', node: machinerySection },
    ].filter((p) => p.node);

    let activeTab = 'tasks';
    const tabBtns = new Map();
    const activate = (id) => {
      activeTab = id;
      for (const p of panes) {
        p.node.hidden = p.id !== id;
        tabBtns.get(p.id)?.classList.toggle('active', p.id === id);
      }
    };
    for (const p of panes) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wb-subtab';
      btn.textContent = p.label;
      btn.onclick = () => activate(p.id);
      tabBtns.set(p.id, btn);
      tabsBar.append(btn);
    }

    // Observe when Machinery populates and turn its 8+ stacked tables into readable sub-tabs.
    const machineryBody = machinerySection.querySelector('div.section');
    if (machineryBody) {
      const observer = new MutationObserver(() => enhanceMachineryOutput(machineryBody));
      observer.observe(machineryBody, { childList: true, subtree: true });
    }

    mainEl.replaceChildren(headingNode, refreshSlot, telemetry, tabsBar, ...panes.map((p) => p.node));
    activate(activeTab);
  }

  function enhanceMachineryOutput(root) {
    const out = [...root.children].find((el) => el.classList.contains('section') && el.querySelector('.machinery-graph'));
    if (!out || out.dataset.studioEnhanced === '1') return;
    out.dataset.studioEnhanced = '1';

    // Partition headings into clean sub-tabs so Machinery never dumps 8 sections vertically.
    const sections = [];
    let current = null;
    const leadNodes = [];
    for (const child of [...out.children]) {
      if (child.tagName === 'H3') {
        current = { title: child.textContent, nodes: [] };
        sections.push(current);
        child.remove();
      } else if (current) {
        current.nodes.push(child);
      } else {
        leadNodes.push(child);
      }
    }
    if (sections.length < 3) return;

    const subBar = element('div', { class: 'wb-subtabs wb-machinery-tabs' });
    const panes = sections.map((sec, idx) => {
      const pane = element('div', { class: 'wb-machinery-pane' }, ...sec.nodes);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wb-subtab' + (idx === 0 ? ' active' : '');
      btn.textContent = sec.title;
      pane.hidden = idx !== 0;
      btn.onclick = () => {
        panes.forEach((p, i) => {
          p.pane.hidden = i !== idx;
          p.btn.classList.toggle('active', i === idx);
        });
      };
      subBar.append(btn);
      return { pane, btn };
    });
    out.replaceChildren(...leadNodes, subBar, ...panes.map((p) => p.pane));
  }

  function inspectSchemaTypeInBay(typeObj, meta) {
    inspectorEmpty = false;
    if (!rightDrawerOpen && window.innerWidth >= 1024) {
      rightDrawerOpen = true;
      document.body.classList.add('wb-inspector-open');
    }
    switchInspectorTab('inspect');

    const props = Object.entries(typeObj.properties ?? {});
    const header = element(
      'div',
      { class: 'wb-ins-head' },
      element(
        'div',
        { class: 'wb-ins-type-row' },
        (() => {
          const d = element('span', { class: 'wb-gnode-dot' });
          d.style.background = meta.color;
          return d;
        })(),
        element('span', { class: 'wb-mono' }, `ObjectType · ${meta.groupLabel}`),
        element('span', { class: 'wb-ins-rev wb-mono' }, (typeObj.status ?? 'active').toUpperCase()),
      ),
      element('h3', { class: 'wb-ins-title' }, typeObj.displayName || typeObj.apiName),
      element('div', { class: 'wb-ins-id wb-mono' }, `${typeObj.apiName} · 主键 ${typeObj.primaryKey} · 标题 ${typeObj.titleProperty}`),
      typeObj.description ? element('p', { class: 'wb-ins-desc' }, typeObj.description) : null,
    );

    const actions = element(
      'div',
      { class: 'wb-ins-actions' },
      button('在表单中编辑此定义', () => meta.editType(), 'primary'),
      button('浏览此类型对象', () => {
        state.type = typeObj.apiName;
        navigate('objects');
      }),
    );

    const sections = [header, actions];

    if (meta.interfaces.length) {
      sections.push(
        element(
          'div',
          { class: 'wb-ins-links' },
          element('h4', { class: 'wb-ins-subhead' }, `实现的 Interfaces (${meta.interfaces.length})`),
          element(
            'div',
            { class: 'wb-ins-link-row' },
            ...meta.interfaces.map((ifName) => element('span', { class: 'wb-schema-pill wb-mono' }, ifName)),
          ),
        ),
      );
    }

    const totalLinks = meta.outgoing.length + meta.incoming.length;
    if (totalLinks) {
      const linkNodes = [];
      for (const l of meta.outgoing) {
        const card = `${l.from.cardinality === 'many' ? 'N' : '1'}:${l.to.cardinality === 'many' ? 'N' : '1'}`;
        linkNodes.push(
          button(`${l.from.name} (${card}) → ${l.to.type}`, () => meta.jumpToType(l.to.type), 'wb-mini-item wb-mono'),
        );
      }
      for (const l of meta.incoming) {
        if (l.from.type === typeObj.apiName) continue;
        const card = `${l.from.cardinality === 'many' ? 'N' : '1'}:${l.to.cardinality === 'many' ? 'N' : '1'}`;
        linkNodes.push(
          button(`${l.from.type}.${l.from.name} (${card}) → 本类型`, () => meta.jumpToType(l.from.type), 'wb-mini-item wb-mono'),
        );
      }
      sections.push(
        element(
          'div',
          { class: 'wb-ins-links' },
          element('h4', { class: 'wb-ins-subhead' }, `关联关系 Link Types (${totalLinks})`),
          element('div', { class: 'wb-mini-list' }, ...linkNodes),
        ),
      );
    }

    if (meta.actions.length) {
      sections.push(
        element(
          'div',
          { class: 'wb-ins-links' },
          element('h4', { class: 'wb-ins-subhead' }, `绑定操作 Action Types (${meta.actions.length})`),
          element(
            'div',
            { class: 'wb-ins-link-row' },
            ...meta.actions.slice(0, 12).map((act) => element('span', { class: 'wb-schema-pill wb-mono' }, act.apiName)),
          ),
        ),
      );
    }

    const propsDl = document.createElement('dl');
    propsDl.className = 'wb-ins-props';
    for (const [key, def] of props) {
      const schemaType = def.schema?.type ?? 'any';
      const metaBits = [schemaType, def.required ? '必填' : '', def.sharedProperty ? `共享:${def.sharedProperty}` : ''].filter(Boolean).join(' · ');
      propsDl.append(
        element(
          'div',
          { class: 'wb-ins-prop' },
          element('dt', { class: 'wb-mono' }, key),
          element('dd', { class: 'wb-mono' }, metaBits),
        ),
      );
    }
    sections.push(element('div', { class: 'wb-ins-links' }, element('h4', { class: 'wb-ins-subhead' }, `属性 Schema (${props.length})`), propsDl));

    inspectorPane.dataset.mode = 'schema';
    inspectorPane.replaceChildren(element('div', { class: 'wb-ins-scroll' }, ...sections));
  }

  // Upgrade Model page with Palantir OMA-style Interactive Schema Mesh Graph + Category Bar & Form Editor.
  let modelViewMode = 'graph'; // 'graph' | 'editor'
  const origModel = pages.model;
  pages.model = async function renderStudioModel() {
    await origModel();
    const toolbar = mainEl.querySelector('.toolbar');
    const groupSelect = toolbar?.querySelector('select');
    const layoutEl = mainEl.querySelector('.model-layout');
    const headingNode = mainEl.querySelector('.page-heading');
    if (!groupSelect || !state.raw || !layoutEl) return;

    // 1. Build Form Editor category pills (replaces hidden dropdown)
    const pillBar = element('div', { class: 'wb-model-cats' });
    const syncButtons = () => {
      for (const b of pillBar.querySelectorAll('button')) {
        b.classList.toggle('active', b.dataset.cat === groupSelect.value);
      }
    };
    for (const opt of [...groupSelect.options]) {
      const count = Array.isArray(state.raw[opt.value]) ? state.raw[opt.value].length : 0;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'wb-cat-pill';
      b.dataset.cat = opt.value;
      b.append(document.createTextNode(opt.textContent), element('span', { class: 'wb-mono wb-cat-count' }, String(count)));
      b.onclick = () => {
        groupSelect.value = opt.value;
        groupSelect.dispatchEvent(new Event('change'));
        syncButtons();
      };
      pillBar.append(b);
    }
    groupSelect.hidden = true;
    toolbar.before(pillBar);
    syncButtons();

    const listBox = mainEl.querySelector('.model-tree');
    const markActive = () => {
      if (!listBox) return;
      const currentTitle = mainEl.querySelector('.model-layout .surface.pad h2')?.textContent?.trim();
      for (const b of listBox.querySelectorAll('button')) {
        b.classList.toggle('is-active', b.textContent?.trim() === currentTitle);
      }
    };
    if (listBox) {
      listBox.addEventListener('click', () => requestAnimationFrame(markActive));
      groupSelect.addEventListener('change', () => requestAnimationFrame(markActive));
      requestAnimationFrame(markActive);
    }

    // 2. Wrap upstream form editor elements into a clean toggleable Editor Container
    const editorContainer = element('div', { class: 'wb-model-editor-wrap' }, pillBar, toolbar, layoutEl);
    const graphHost = element('div', { class: 'wb-schema-host surface' });

    // 3. Top Segmented Mode Bar: 网状关系图 (Ontology Graph) | 列表与表单编辑
    const modeBar = element('div', { class: 'wb-model-modebar' });
    const modeSeg = element('div', { class: 'wb-seg-group' });
    const btnGraph = document.createElement('button');
    btnGraph.type = 'button';
    btnGraph.className = 'wb-seg-btn';
    btnGraph.append(icon('mesh', 13), document.createTextNode(' 网状关系图 (Ontology Graph)'));
    const btnEditor = document.createElement('button');
    btnEditor.type = 'button';
    btnEditor.className = 'wb-seg-btn';
    btnEditor.append(icon('edit', 13), document.createTextNode(' 列表与表单编辑'));
    modeSeg.append(btnGraph, btnEditor);

    const quickCreateObj = button('+ 新建对象类型', () => {
      applyMode('editor');
      groupSelect.value = 'objectTypes';
      groupSelect.dispatchEvent(new Event('change'));
      syncButtons();
      requestAnimationFrame(() => {
        const addBtn = [...toolbar.querySelectorAll('button')].find((b) => b.textContent?.includes('新建'));
        addBtn?.click();
      });
    });
    const quickCreateLink = button('+ 新建关系类型', () => {
      applyMode('editor');
      groupSelect.value = 'linkTypes';
      groupSelect.dispatchEvent(new Event('change'));
      syncButtons();
      requestAnimationFrame(() => {
        const addBtn = [...toolbar.querySelectorAll('button')].find((b) => b.textContent?.includes('新建'));
        addBtn?.click();
      });
    });
    const modeActions = element('div', { class: 'wb-model-mode-actions' }, quickCreateObj, quickCreateLink);
    const summaryChips = element(
      'div',
      { class: 'wb-model-summary wb-mono' },
      `${state.raw.objectTypes?.length ?? 0} 对象 · ${state.raw.linkTypes?.length ?? 0} 关系 · ${state.raw.interfaceTypes?.length ?? 0} Interfaces · ${state.raw.actionTypes?.length ?? 0} 操作`,
    );
    modeBar.append(modeSeg, summaryChips, modeActions);

    let schemaController = null;
    const applyMode = (mode) => {
      modelViewMode = mode;
      btnGraph.classList.toggle('active', mode === 'graph');
      btnEditor.classList.toggle('active', mode === 'editor');
      graphHost.hidden = mode !== 'graph';
      editorContainer.hidden = mode !== 'editor';
      if (mode === 'graph') {
        requestAnimationFrame(() => schemaController?.fitToView());
      }
    };

    const jumpToEditorForType = (apiName) => {
      applyMode('editor');
      if (groupSelect.value !== 'objectTypes') {
        groupSelect.value = 'objectTypes';
        groupSelect.dispatchEvent(new Event('change'));
        syncButtons();
      }
      requestAnimationFrame(() => {
        const targetBtn = [...(listBox?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === apiName);
        if (targetBtn) {
          targetBtn.click();
          targetBtn.scrollIntoView({ block: 'nearest' });
        }
      });
    };

    btnGraph.onclick = () => applyMode('graph');
    btnEditor.onclick = () => applyMode('editor');

    if (headingNode) {
      headingNode.after(modeBar, graphHost, editorContainer);
    } else {
      mainEl.prepend(modeBar, graphHost, editorContainer);
    }

    schemaController = createSchemaGraph(graphHost, {
      raw: state.raw,
      onSelectType: inspectSchemaTypeInBay,
      onEditType: jumpToEditorForType,
    });

    if (state.modelFocusType) {
      const target = state.modelFocusType;
      state.modelFocusType = null;
      applyMode('graph');
      requestAnimationFrame(() => schemaController?.focusObjectType(target));
    } else {
      applyMode(modelViewMode);
    }
  };

  // Enhance Objects page: live arrival refresh slot, readable coordinate formatting, and docked Inspector sync.
  const formatCoordinateCells = (root) => {
    for (const cell of root.querySelectorAll('td, .property dd')) {
      const txt = cell.textContent?.trim();
      if (!txt || !txt.startsWith('{"lat":')) continue;
      try {
        const parsed = JSON.parse(txt);
        if (typeof parsed.lat === 'number' && typeof parsed.lng === 'number') {
          cell.textContent = `${Math.abs(parsed.lat).toFixed(4)}°${parsed.lat >= 0 ? 'N' : 'S'}, ${Math.abs(parsed.lng).toFixed(4)}°${parsed.lng >= 0 ? 'E' : 'W'}`;
          cell.classList.add('wb-mono');
        }
      } catch {
        // Leave non-JSON values untouched.
      }
    }
  };
  const origObjects = pages.objects;
  pages.objects = async function renderStudioObjects() {
    mainEl.classList.remove('wb-graph-main');
    await origObjects();
    const headingNode = mainEl.querySelector('.page-heading');
    if (headingNode && !mainEl.querySelector('#wb-live-refresh-slot')) {
      headingNode.after(element('div', { id: 'wb-live-refresh-slot' }));
    }
    formatCoordinateCells(mainEl);
    const splitEl = mainEl.querySelector('.split');
    if (splitEl) {
      const obs = new MutationObserver(() => formatCoordinateCells(splitEl));
      obs.observe(splitEl, { childList: true, subtree: true });
      splitEl.addEventListener('click', (event) => {
        const row = event.target?.closest?.('tbody tr.selectable');
        if (!row) return;
        const tbody = row.parentElement;
        const idx = tbody ? [...tbody.children].indexOf(row) : -1;
        const picked = (idx >= 0 ? state.rows?.[idx] : null) ?? state.selected;
        if (picked?.ref) void inspectObjectInBay(picked);
      });
    }
  };

  const origScenarios = pages.scenarios;
  pages.scenarios = async function renderStudioScenarios(reviewPage = 1) {
    mainEl.classList.remove('wb-graph-main');
    await origScenarios(reviewPage);
    syncChrome();
  };

  // --- 7. Hook Lifecycle Events (Connect / Navigate / Logout) ---
  const origConnected = window.connected;
  if (typeof origConnected === 'function') {
    window.connected = async function studioConnected(...args) {
      const result = await origConnected.apply(this, args);
      // Default to Command Center showcase view upon connecting for admin/editor roles
      if (state.membership?.role !== 'member' && (state.page === 'objects' || !state.page)) {
        state.page = 'overview';
        document.querySelectorAll('[data-page]').forEach((b) => b.classList.toggle('active', b.dataset.page === 'overview'));
        await render();
      }
      syncChrome();
      void live.connect();
      return result;
    };
  }

  const origNavigate = window.navigate;
  if (typeof origNavigate === 'function') {
    window.navigate = function studioNavigate(page, ...rest) {
      disposeOverview?.();
      disposeOverview = null;
      activeGraphController = null;
      activeMapPulse = null;
      mainEl?.classList.toggle('wb-graph-main', page === 'graph');
      if (page !== 'model' && inspectorTab === 'inspect' && inspectorPane.dataset.mode === 'schema') {
        switchInspectorTab('stream');
      }
      live.clearUnread(page);
      const res = origNavigate.call(this, page, ...rest);
      syncChrome();
      return res;
    };
  }

  const logoutBtn = document.querySelector('#logout');
  logoutBtn?.addEventListener('click', () => live.stop());

  const orgScopeSelect = document.querySelector('#organization-scope');
  orgScopeSelect?.addEventListener('change', () => {
    if (state.token) {
      setTimeout(() => {
        void live.connect();
        syncChrome();
      }, 0);
    }
  });

  // Re-evaluate live relative timestamps every 15s.
  setInterval(() => {
    if (live.state.lastArrival) syncChrome();
  }, 15000);

  // Sync immediately if token already present from sessionStorage, and land on Command Center for showcase.
  if (state.token) {
    void live.connect();
    if (state.model) {
      if (state.membership?.role !== 'member' && state.page === 'objects') {
        state.page = 'overview';
        document.querySelectorAll('[data-page]').forEach((b) => b.classList.toggle('active', b.dataset.page === 'overview'));
      }
      void render();
    }
  }
  renderStreamList();
  syncChrome();

  const handle = {
    live,
    syncChrome,
    inspectObject: inspectObjectInBay,
    registerMapPulse(fn) {
      activeMapPulse = fn;
    },
  };
  window.__eigosStudio = handle;
  return handle;
}
