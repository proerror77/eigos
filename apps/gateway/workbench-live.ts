import type express from 'express';
import { z } from 'zod';
import { PermissionDenied, requireScope, type Principal } from '../../packages/core/identity.js';
import { Access } from '../../packages/runtime/access.js';
import { listActionLog } from '../../packages/runtime/action-log.js';
import { Automation } from '../../packages/runtime/automation.js';
import { footprintChanges, latestCommit, type ChangeFootprint } from '../../packages/runtime/change-feed.js';
import type { Database } from '../../packages/runtime/database.js';
import type { InstalledRuntime } from '../../packages/runtime/installation.js';
import type { Metadata, PublishedOntology } from '../../packages/runtime/metadata.js';
import { organizationIdSchema } from '../../packages/runtime/organizations.js';
import { Scenarios } from '../../packages/runtime/scenarios.js';
import type { Task, Tasks } from '../../packages/runtime/tasks.js';

const MAX_STREAMS_PER_OWNER = 8;
const MAX_TOTAL_STREAMS = 64;

const streamRequestSchema = z
  .strictObject({
    ontology: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9]*$/)
      .max(80)
      .optional(),
    organization: organizationIdSchema.optional(),
  })
  .optional();

export interface LiveEventItem {
  id: string;
  kind: 'task' | 'pa' | 'action' | 'workflow' | 'review' | 'commit';
  tone: 'info' | 'success' | 'warning' | 'danger';
  channel: string;
  title: string;
  detail: string;
  timestamp: string;
  targetPage: string;
  targetId?: string;
  objectTypes?: string[];
  linkTypes?: string[];
  state?: string;
}

export interface LiveSnapshot {
  ontology: string;
  release: string;
  version: string;
  commit: string;
  timestamp: string;
  counts: {
    tasks: number;
    activeTasks: number;
    paWaiting: number;
    workflows: number;
    pendingReviews: number;
    actions: number;
  };
  events: LiveEventItem[];
}

function readableFootprint(access: Access, model: PublishedOntology): ChangeFootprint {
  const described = access.describe(model);
  return {
    types: described.objectTypes.map((item) => item.apiName),
    links: described.linkTypes.map((item) => item.apiName),
    local: false,
  };
}

type ProjectedTask = {
  id: string;
  conversationId?: string;
  state: string;
  result: unknown;
  error: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
};

type PublicTaskFn = (task: Task) => unknown;

function taskSummary(task: ProjectedTask): LiveEventItem {
  const result = task.result as Record<string, unknown> | null | undefined;
  const isPa = task.state === 'input-required' && result?.kind === 'pa-request';
  const isClarify = task.state === 'input-required' && !isPa;
  const capability = typeof result?.capability === 'string' ? result.capability : undefined;
  const stateMap: Record<string, { tone: LiveEventItem['tone']; label: string }> = {
    submitted: { tone: 'info', label: '已入队' },
    working: { tone: 'info', label: '执行中' },
    'input-required': { tone: 'warning', label: isPa ? '等待 PA 回传' : '等待补充信息' },
    completed: { tone: 'success', label: '已完成' },
    failed: { tone: 'danger', label: '执行失败' },
    canceled: { tone: 'info', label: '已取消' },
  };
  const info = stateMap[task.state] ?? { tone: 'info', label: task.state };
  const title = isPa
    ? `PA 请求 · ${capability ?? '待响应'}`
    : isClarify
      ? '任务需要补充输入'
      : `任务 ${task.id.slice(0, 8)} · ${info.label}`;
  const detail = task.error
    ? task.error
    : task.conversationId
      ? `会话 ${task.conversationId.slice(0, 12)} · ${info.label}`
      : `任务 ID ${task.id.slice(0, 12)} · ${info.label}`;
  return {
    id: `task:${task.id}:${task.state}:${new Date(task.updatedAt).getTime()}`,
    kind: isPa ? 'pa' : 'task',
    tone: info.tone,
    channel: isPa ? 'PA' : 'TASK',
    title,
    detail,
    timestamp: new Date(task.updatedAt).toISOString(),
    targetPage: 'processes',
    targetId: task.id,
    state: task.state,
  };
}

export function mountWorkbenchLiveStream(
  app: express.Express,
  db: Database,
  metadata: Metadata,
  tasks: Tasks,
  capabilities: InstalledRuntime,
  principal: (req: express.Request) => Principal,
  publicTask: PublicTaskFn,
) {
  const automation = new Automation(db, metadata, capabilities.actions);
  const scenarios = new Scenarios(db);
  const activeStreamsByOwner = new Map<string, number>();
  let totalActiveStreams = 0;

  async function collectState(p: Principal, ontology: string, organization?: string, previousCommit?: string) {
    requireScope(p, 'ontology:read');
    let access = await Access.load(db, p, undefined, [ontology]);
    if (organization !== undefined) {
      access = access.forOrganization(organization);
    }
    const model = await metadata.active(ontology);
    access.require(ontology, 'view_definition', ontology);
    const footprint = readableFootprint(access, model);
    const scopeOwner = access.principal.owner;
    const commit = await latestCommit(db, scopeOwner, db.pool);

    const events: LiveEventItem[] = [];
    let commitChanges: { types: string[]; links: string[] } | undefined;
    if (previousCommit && BigInt(commit) > BigInt(previousCommit) && (footprint.types.length || footprint.links.length)) {
      const diff = await footprintChanges(db, scopeOwner, footprint, db.pool, previousCommit, commit, ontology);
      if (diff.types.length || diff.links.length) {
        commitChanges = { types: diff.types, links: diff.links };
        const changedLabel = [...diff.types, ...diff.links].slice(0, 3).join('、');
        events.push({
          id: `commit:${commit}`,
          kind: 'commit',
          tone: 'success',
          channel: 'DATA',
          title: `本体数据更新 · Commit #${commit}`,
          detail: `受影响类型：${changedLabel}${diff.types.length + diff.links.length > 3 ? ' 等' : ''}`,
          timestamp: new Date().toISOString(),
          targetPage: 'objects',
          objectTypes: diff.types,
          linkTypes: diff.links,
        });
      }
    }

    const taskRows: ProjectedTask[] = [];
    try {
      const rows = (
        await db.query<{ id: string }>(
          `SELECT id FROM ${db.schema}.tasks WHERE owner=$1 AND ontology=$2 ORDER BY updated_at DESC LIMIT 20`,
          [p.owner, ontology],
        )
      ).rows;
      for (const row of rows) {
        try {
          taskRows.push(publicTask(await tasks.get(p, row.id)) as ProjectedTask);
        } catch {
          // Skip tasks whose current permissions no longer allow projection.
        }
      }
    } catch {
      // Tasks table read is best-effort if restricted for a principal.
    }

    let actionItems: Awaited<ReturnType<typeof listActionLog>>['items'] = [];
    try {
      actionItems = (await listActionLog(db, metadata, access, ontology, { limit: 15 })).items;
    } catch {
      actionItems = [];
    }

    let workflowItems: {
      id: string;
      name: string;
      state: string;
      step: number;
      stepCount: number;
      error?: string | null;
      updatedAt?: string;
    }[] = [];
    try {
      const listed = (await automation.list(access, model, 'workflow_runs')) as {
        items?: typeof workflowItems;
      };
      workflowItems = listed.items ?? [];
    } catch {
      workflowItems = [];
    }

    let reviewItems: Awaited<ReturnType<Scenarios['pendingReviews']>>['items'] = [];
    try {
      reviewItems = (await scenarios.pendingReviews(access, model, 1)).items;
    } catch {
      reviewItems = [];
    }

    if (!(await access.canReturn(access.dataRequirements()))) {
      throw new PermissionDenied('Result permissions changed');
    }

    for (const item of taskRows) events.push(taskSummary(item));
    for (const item of actionItems) {
      events.push({
        id: `action:${item.requestId}`,
        kind: 'action',
        tone: 'success',
        channel: 'ACTION',
        title: `Action 已提交 · ${item.action}`,
        detail: `${item.executorKind === 'function' ? '函数执行' : '声明式规则'} · 请求 ${item.requestId.slice(0, 10)}`,
        timestamp: item.appliedAt,
        targetPage: 'objects',
        targetId: item.requestId,
      });
    }
    for (const run of workflowItems.slice(0, 12)) {
      const tone: LiveEventItem['tone'] =
        run.state === 'failed'
          ? 'danger'
          : run.state === 'waiting-approval' || run.state === 'waiting-proposal'
            ? 'warning'
            : run.state === 'completed'
              ? 'success'
              : 'info';
      events.push({
        id: `wf:${run.id}:${run.state}:${run.step}`,
        kind: 'workflow',
        tone,
        channel: 'FLOW',
        title: `流程 · ${run.name}`,
        detail: `状态 ${run.state} · 步骤 ${run.step}/${run.stepCount}${run.error ? ' · ' + run.error : ''}`,
        timestamp: run.updatedAt ?? new Date().toISOString(),
        targetPage: 'processes',
        targetId: run.id,
        state: run.state,
      });
    }
    for (const rev of reviewItems.slice(0, 10)) {
      events.push({
        id: `rev:${rev.id}:${rev.revision}:${rev.approved ? 1 : 0}:${rev.conflicts ? 1 : 0}`,
        kind: 'review',
        tone: rev.conflicts ? 'danger' : rev.approved ? 'success' : 'warning',
        channel: 'REVIEW',
        title: `方案审阅 · ${rev.name}`,
        detail: `修订 ${rev.revision} · ${rev.approved ? '已批准' : rev.conflicts ? '存在冲突' : '待审阅'}`,
        timestamp: new Date().toISOString(),
        targetPage: 'scenarios',
        targetId: rev.id,
        state: rev.approved ? 'approved' : rev.conflicts ? 'conflict' : 'pending',
      });
    }

    events.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));

    const snapshot: LiveSnapshot = {
      ontology,
      release: model.release,
      version: model.document.version,
      commit,
      timestamp: new Date().toISOString(),
      counts: {
        tasks: taskRows.length,
        activeTasks: taskRows.filter((item) => ['submitted', 'working', 'input-required'].includes(item.state)).length,
        paWaiting: taskRows.filter((item) => item.state === 'input-required').length,
        workflows: workflowItems.length,
        pendingReviews: reviewItems.filter((item) => !item.approved).length,
        actions: actionItems.length,
      },
      events: events.slice(0, 30),
    };
    return { snapshot, commitChanges };
  }

  app.post('/workbench/live-snapshot', async (req, res) => {
    const parsed = streamRequestSchema.parse(req.body && Object.keys(req.body).length ? req.body : undefined);
    const ontology = parsed?.ontology ?? 'Eigos';
    const { snapshot } = await collectState(principal(req), ontology, parsed?.organization);
    res.setHeader('Cache-Control', 'no-store');
    res.json(snapshot);
  });

  app.post('/workbench/live-stream', async (req, res) => {
    const parsed = streamRequestSchema.parse(req.body && Object.keys(req.body).length ? req.body : undefined);
    const ontology = parsed?.ontology ?? 'Eigos';
    const organization = parsed?.organization;
    const p = principal(req);
    const ownerCount = activeStreamsByOwner.get(p.owner) ?? 0;
    if (ownerCount >= MAX_STREAMS_PER_OWNER || totalActiveStreams >= MAX_TOTAL_STREAMS) {
      res.status(429).json({ error: 'Too many active workbench live streams' });
      return;
    }
    const initial = await collectState(p, ontology, organization);
    if ((activeStreamsByOwner.get(p.owner) ?? 0) >= MAX_STREAMS_PER_OWNER || totalActiveStreams >= MAX_TOTAL_STREAMS) {
      res.status(429).json({ error: 'Too many active workbench live streams' });
      return;
    }
    activeStreamsByOwner.set(p.owner, (activeStreamsByOwner.get(p.owner) ?? 0) + 1);
    totalActiveStreams += 1;

    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    res.flushHeaders?.();

    const writeEvent = (event: string, data: unknown) => {
      if (res.destroyed || res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const seen = new Set(initial.snapshot.events.map((item) => item.id));
    let lastCommit = initial.snapshot.commit;
    let lastRelease = initial.snapshot.release;
    let lastCountsJson = JSON.stringify(initial.snapshot.counts);
    let closed = false;
    let polling = false;
    let ticks = 0;

    writeEvent('snapshot', initial.snapshot);

    const stop = () => {
      if (closed) return;
      closed = true;
      clearInterval(pollTimer);
      clearTimeout(lifetimeTimer);
      totalActiveStreams = Math.max(0, totalActiveStreams - 1);
      const remaining = (activeStreamsByOwner.get(p.owner) ?? 1) - 1;
      if (remaining <= 0) activeStreamsByOwner.delete(p.owner);
      else activeStreamsByOwner.set(p.owner, remaining);
    };
    req.once('close', stop);
    req.once('aborted', stop);
    req.socket?.once('close', stop);
    res.once('close', stop);

    const pollTimer = setInterval(() => {
      if (closed || polling || res.destroyed || res.writableEnded) return;
      polling = true;
      ticks += 1;
      void db
        .withOwner(p.owner, () => collectState(p, ontology, organization, lastCommit))
        .then(({ snapshot, commitChanges }) => {
          if (closed) return;
          const arrivals: LiveEventItem[] = [];
          for (const item of snapshot.events) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              arrivals.push(item);
            }
          }
          if (seen.size > 400) {
            const recent = new Set(snapshot.events.map((item) => item.id));
            seen.clear();
            for (const id of recent) seen.add(id);
          }
          const commitAdvanced = snapshot.commit !== lastCommit;
          const releaseChanged = snapshot.release !== lastRelease;
          const countsJson = JSON.stringify(snapshot.counts);
          const countsChanged = countsJson !== lastCountsJson;
          lastCommit = snapshot.commit;
          lastRelease = snapshot.release;
          lastCountsJson = countsJson;

          if (arrivals.length || commitAdvanced || releaseChanged || countsChanged) {
            writeEvent('arrival', {
              ontology: snapshot.ontology,
              release: snapshot.release,
              version: snapshot.version,
              commit: snapshot.commit,
              commitAdvanced,
              releaseChanged,
              commitChanges,
              counts: snapshot.counts,
              items: arrivals,
              timestamp: snapshot.timestamp,
            });
          } else if (ticks % 10 === 0) {
            res.write(': keepalive\n\n');
          }
        })
        .catch(() => {
          if (!closed && !res.destroyed && !res.writableEnded) {
            writeEvent('reconnect', { reason: 'refresh' });
            stop();
            res.end();
          }
        })
        .finally(() => {
          polling = false;
        });
    }, 1500);

    const lifetimeTimer = setTimeout(() => {
      if (!closed && !res.destroyed && !res.writableEnded) {
        writeEvent('reconnect', { reason: 'rotate' });
        stop();
        res.end();
      }
    }, 240_000);
    pollTimer.unref?.();
    lifetimeTimer.unref?.();
  });
}
