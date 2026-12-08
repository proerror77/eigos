export function createLiveEngine({ getToken, getOntology, getOrganization = () => null }) {
  const buildBody = () => {
    const body = { ontology: getOntology() };
    const org = getOrganization?.();
    if (org) body.organization = org;
    return JSON.stringify(body);
  };
  const listeners = new Set();
  const state = {
    status: 'offline',
    commit: '0',
    release: '',
    version: '',
    counts: { tasks: 0, activeTasks: 0, paWaiting: 0, workflows: 0, pendingReviews: 0, actions: 0 },
    events: [],
    unreadByPage: {},
    lastArrival: null,
    paused: false,
    demoSeq: 0,
  };

  let controller = null;
  let reconnectTimer = null;
  let fallbackTimer = null;
  let retryDelay = 1500;
  let started = false;

  function emit(type, payload = {}) {
    for (const fn of listeners) {
      try {
        fn({ type, state, ...payload });
      } catch {
        // Keep listener errors isolated from stream consumption.
      }
    }
  }

  function mergeEvents(incoming, markArrival = false) {
    if (!incoming?.length) return [];
    const seen = new Set(state.events.map((item) => item.id));
    const added = [];
    for (const item of incoming) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      const tagged = { ...item, fresh: markArrival, receivedAt: Date.now() };
      added.push(tagged);
    }
    if (added.length) {
      state.events = [...added, ...state.events].slice(0, 60);
      if (markArrival) {
        state.lastArrival = added[0];
        for (const item of added) {
          if (item.targetPage) {
            state.unreadByPage[item.targetPage] = (state.unreadByPage[item.targetPage] ?? 0) + 1;
          }
        }
      }
    }
    return added;
  }

  function clearUnread(page) {
    if (state.unreadByPage[page]) {
      delete state.unreadByPage[page];
      emit('unread', { page });
    }
  }

  function setStatus(next) {
    if (state.status === next) return;
    state.status = next;
    emit('status', { status: next });
  }

  async function consumeSse(response, signal) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let split = buffer.indexOf('\n\n');
      while (split !== -1) {
        const block = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        let eventName = 'message';
        const dataLines = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length) {
          try {
            handleFrame(eventName, JSON.parse(dataLines.join('\n')));
          } catch {
            // Ignore malformed keepalive frames.
          }
        }
        split = buffer.indexOf('\n\n');
      }
    }
  }

  function handleFrame(eventName, data) {
    if (eventName === 'snapshot') {
      retryDelay = 1500;
      setStatus('connected');
      state.commit = String(data.commit ?? '0');
      state.release = data.release ?? '';
      state.version = data.version ?? '';
      if (data.counts) state.counts = { ...state.counts, ...data.counts };
      state.events = (data.events ?? []).map((item) => ({ ...item, fresh: false }));
      if (!state.lastArrival && state.events.length) state.lastArrival = state.events[0];
      emit('snapshot', { data });
      return;
    }
    if (eventName === 'arrival') {
      if (state.paused) return;
      state.commit = String(data.commit ?? state.commit);
      if (data.release) state.release = data.release;
      if (data.version) state.version = data.version;
      if (data.counts) state.counts = { ...state.counts, ...data.counts };
      const added = mergeEvents(data.items ?? [], true);
      emit('arrival', {
        items: added,
        commitAdvanced: Boolean(data.commitAdvanced),
        commitChanges: data.commitChanges,
        releaseChanged: Boolean(data.releaseChanged),
      });
      return;
    }
    if (eventName === 'reconnect') {
      scheduleReconnect(300);
    }
  }

  function scheduleReconnect(delay = retryDelay) {
    clearTimeout(reconnectTimer);
    if (!started || !getToken()) return;
    reconnectTimer = setTimeout(() => {
      if (started && getToken()) void connect();
    }, delay);
  }

  function startFallbackPolling() {
    clearInterval(fallbackTimer);
    setStatus('connected');
    fallbackTimer = setInterval(async () => {
      const token = getToken();
      if (!token || state.paused || !started) return;
      try {
        const res = await fetch('/workbench/live-snapshot', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: buildBody(),
        });
        if (!res.ok) return;
        const data = await res.json();
        const commitAdvanced = String(data.commit ?? '0') !== state.commit;
        state.commit = String(data.commit ?? state.commit);
        if (data.counts) state.counts = { ...state.counts, ...data.counts };
        const added = mergeEvents(data.events ?? [], true);
        if (added.length || commitAdvanced) {
          emit('arrival', { items: added, commitAdvanced, releaseChanged: false });
        }
      } catch {
        // Silent retry on next tick.
      }
    }, 3500);
  }

  async function connect() {
    const token = getToken();
    if (!token) {
      stop();
      return;
    }
    clearTimeout(reconnectTimer);
    clearInterval(fallbackTimer);
    if (controller) controller.abort();
    controller = new AbortController();
    const signal = controller.signal;
    started = true;
    setStatus('connecting');
    try {
      const response = await fetch('/workbench/live-stream', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: buildBody(),
        signal,
      });
      if (response.status === 404 || response.status === 405) {
        startFallbackPolling();
        return;
      }
      if (!response.ok || !response.body) {
        throw new Error('stream status ' + response.status);
      }
      await consumeSse(response, signal);
      if (!signal.aborted && started) {
        setStatus('connecting');
        scheduleReconnect(600);
      }
    } catch {
      if (signal.aborted || !started) return;
      setStatus('connecting');
      retryDelay = Math.min(retryDelay * 1.6, 12000);
      scheduleReconnect(retryDelay);
    }
  }

  function stop() {
    started = false;
    clearTimeout(reconnectTimer);
    clearInterval(fallbackTimer);
    if (controller) controller.abort();
    controller = null;
    setStatus('offline');
  }

  function togglePause() {
    state.paused = !state.paused;
    emit('pause', { paused: state.paused });
    return state.paused;
  }

  /** Fires a clearly labeled synthetic arrival sequence so operators can verify live animations on an idle host. */
  function triggerDemoPulse(objectTypes = []) {
    const sampleType = objectTypes[0]?.apiName ?? 'RideRequest';
    const secondType = objectTypes[1]?.apiName ?? objectTypes[0]?.apiName ?? 'Place';
    const batch = ++state.demoSeq;
    const baseCommit = Number(state.commit || 0) || 100;
    const sequence = [
      {
        delay: 0,
        item: {
          id: `demo:msg:${batch}:${Date.now()}`,
          kind: 'task',
          tone: 'info',
          channel: 'MCP',
          title: `合成演示 · 收到新 Agent 任务 #${batch}`,
          detail: '外部 MCP 会话投递实时查询，已进入合批执行通道（演示信号）',
          timestamp: new Date().toISOString(),
          targetPage: 'processes',
          synthetic: true,
        },
      },
      {
        delay: 900,
        commitDelta: 1,
        types: [sampleType, secondType],
        item: {
          id: `demo:act:${batch}:${Date.now() + 1}`,
          kind: 'action',
          tone: 'success',
          channel: 'DATA',
          title: `合成演示 · ${sampleType} 资料实时写入`,
          detail: `本体提交推进至 #${baseCommit + 1} · 图谱节点与对象列表同步脉冲（演示信号）`,
          timestamp: new Date().toISOString(),
          targetPage: 'graph',
          objectTypes: [sampleType, secondType],
          synthetic: true,
        },
      },
      {
        delay: 1850,
        item: {
          id: `demo:pa:${batch}:${Date.now() + 2}`,
          kind: 'pa',
          tone: 'warning',
          channel: 'PA',
          title: '合成演示 · PA 等待确认请求到达',
          detail: 'calendar.freebusy 待人工/PA 回传，点击右侧流卡片可直接跳转处理（演示信号）',
          timestamp: new Date().toISOString(),
          targetPage: 'processes',
          synthetic: true,
        },
      },
    ];

    for (const step of sequence) {
      setTimeout(() => {
        if (step.commitDelta) state.commit = String(Number(state.commit || baseCommit) + step.commitDelta);
        const added = mergeEvents([step.item], true);
        emit('arrival', {
          items: added,
          commitAdvanced: Boolean(step.commitDelta),
          commitChanges: step.types ? { types: step.types, links: [] } : undefined,
          synthetic: true,
        });
      }, step.delay);
    }
  }

  return {
    state,
    connect,
    stop,
    togglePause,
    clearUnread,
    triggerDemoPulse,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
