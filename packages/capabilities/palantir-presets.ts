import { digest, NotFound } from '../core/identity.js';
import {
  provisionEigosAutomationsSchema,
  provisionScenarioEvaluationsSchema,
  type ProvisionEigosAutomationsInput,
  type ProvisionScenarioEvaluationsInput,
} from '../ontology/palantir-presets.js';
import { syntheticPartnerRideRules } from '../ontology/partner-ride-lifecycle.js';
import type { ObjectRef } from '../ontology/schema.js';
import type { Access } from '../runtime/access.js';
import { initializeActionUndo } from '../runtime/action-journal.js';
import type { Actions } from '../runtime/actions.js';
import { Automation, initializeAutomation } from '../runtime/automation.js';
import type { Database } from '../runtime/database.js';
import type { Functions } from '../runtime/functions.js';
import type { Metadata, PublishedOntology } from '../runtime/metadata.js';
import { Objects } from '../runtime/objects.js';
import { initializeProcessNotifications } from '../runtime/process-notifications.js';
import {
  initializeScenarioEvaluations,
  ScenarioEvaluations,
  type compareScenariosSchema,
} from '../runtime/scenario-evaluation.js';
import { initializeScenarioLifecycle, Scenarios } from '../runtime/scenarios.js';
import type { z } from 'zod';

type CompareInput = z.input<typeof compareScenariosSchema>;

interface SeededPlanCase {
  name: string;
  evaluatedAt: string;
  plan: ObjectRef;
  resource: ObjectRef;
  availability: ObjectRef;
  activities: {
    first: ObjectRef;
    second: ObjectRef;
    third: ObjectRef;
  };
  slots: {
    compactSecond: { start: string; end: string };
    compactThird: { start: string; end: string };
    safeSecond: { start: string; end: string };
    safeThird: { start: string; end: string };
    eveningDebrief: { id: string; name: string; start: string; end: string };
  };
  evidence: Array<{ object: ObjectRef; revision: number }>;
}

const utcDateAfterDays = (baseMs: number, daysAhead: number): string => {
  const target = new Date(baseMs + daysAhead * 86_400_000);
  return target.toISOString().slice(0, 10);
};

async function upsertObject(
  graph: Objects,
  ref: ObjectRef,
  properties: Record<string, unknown>,
): Promise<number> {
  const existing = await graph.read(ref).catch(error => {
    if (error instanceof NotFound) return undefined;
    throw error;
  });
  if (!existing) {
    await graph.create(ref, properties);
  } else if (digest(existing.properties) !== digest(properties)) {
    await graph.edit(ref, existing.revision, properties);
  }
  return (await graph.read(ref)).revision;
}

async function seedScheduleCase(
  db: Database,
  access: Access,
  model: PublishedOntology,
  spec: {
    namespace: string;
    key: string;
    caseName: string;
    planTitle: string;
    dateStr: string;
    observedAt: string;
    evaluatedAt: string;
    expiresAt: string;
    activityNames: [string, string, string];
    debriefName: string;
  },
): Promise<SeededPlanCase> {
  const owner = access.principal.owner;
  const plan: ObjectRef = { type: 'SchedulePlan', id: digest([owner, 'palantir-eval-plan', spec.namespace, spec.key]) };
  const resource: ObjectRef = { type: 'ScheduleResource', id: digest([owner, 'palantir-eval-resource', spec.namespace, spec.key]) };
  const availability: ObjectRef = { type: 'CalendarAvailability', id: digest([resource.id, plan.id]) };
  const act1: ObjectRef = { type: 'ScheduledActivity', id: digest([plan.id, 'leg-1']) };
  const act2: ObjectRef = { type: 'ScheduledActivity', id: digest([plan.id, 'leg-2']) };
  const act3: ObjectRef = { type: 'ScheduledActivity', id: digest([plan.id, 'leg-3']) };

  const iso = (hhmm: string) => new Date(`${spec.dateStr}T${hhmm}:00+08:00`).toISOString();
  const planStart = iso('13:00');
  const planEnd = iso('22:00');

  return db.withOwner(owner, () =>
    db.transaction(async client => {
      const graph = new Objects(db, model, access, client);
      const resourceRev = await upsertObject(graph, resource, {
        id: resource.id,
        name: `${spec.planTitle}日历资源`,
      });
      const availabilityRev = await upsertObject(graph, availability, {
        id: availability.id,
        name: `${spec.planTitle}可用时段快照`,
        complete: true,
        start: planStart,
        end: planEnd,
        timeZone: 'Asia/Shanghai',
        observedAt: spec.observedAt,
        expiresAt: spec.expiresAt,
        sourceVersion: `preset-${spec.namespace}-${spec.key}-v1`,
        evidence: 'synthetic',
        calendars: ['primary-executive-calendar'],
        windows: [{ start: planStart, end: planEnd }],
        busy: [{ start: iso('16:00'), end: iso('17:00') }],
      });
      const planRev = await upsertObject(graph, plan, {
        id: plan.id,
        name: spec.planTitle,
        start: planStart,
        end: planEnd,
        timeZone: 'Asia/Shanghai',
        durationMinutes: 60,
        state: 'confirmed',
      });

      const act1Rev = await upsertObject(graph, act1, {
        id: act1.id,
        name: spec.activityNames[0],
        start: iso('13:30'),
        end: iso('14:30'),
      });
      const act2Rev = await upsertObject(graph, act2, {
        id: act2.id,
        name: spec.activityNames[1],
        start: iso('14:45'),
        end: iso('15:45'),
      });
      const act3Rev = await upsertObject(graph, act3, {
        id: act3.id,
        name: spec.activityNames[2],
        start: iso('17:30'),
        end: iso('19:30'),
      });

      await graph.linkBatch([
        { type: 'ResourceAvailability', from: resource, to: availability },
        { type: 'PlanResource', from: plan, to: resource },
        { type: 'PlanAvailability', from: plan, to: availability },
        { type: 'ActivityPlan', from: act1, to: plan },
        { type: 'ActivityPlan', from: act2, to: plan },
        { type: 'ActivityPlan', from: act3, to: plan },
        { type: 'ActivityResource', from: act1, to: resource },
        { type: 'ActivityResource', from: act2, to: resource },
        { type: 'ActivityResource', from: act3, to: resource },
        { type: 'ActivityDependency', from: act2, to: act1 },
        { type: 'ActivityDependency', from: act3, to: act2 },
      ]);

      return {
        name: spec.caseName,
        evaluatedAt: spec.evaluatedAt,
        plan,
        resource,
        availability,
        activities: { first: act1, second: act2, third: act3 },
        slots: {
          compactSecond: { start: iso('14:35'), end: iso('15:35') },
          compactThird: { start: iso('17:05'), end: iso('19:05') },
          safeSecond: { start: iso('14:55'), end: iso('15:55') },
          safeThird: { start: iso('18:00'), end: iso('20:00') },
          eveningDebrief: {
            id: 'evening-debrief',
            name: spec.debriefName,
            start: iso('20:00'),
            end: iso('21:00'),
          },
        },
        evidence: [
          { object: plan, revision: planRev },
          { object: resource, revision: resourceRev },
          { object: availability, revision: availabilityRev },
          { object: act1, revision: act1Rev },
          { object: act2, revision: act2Rev },
          { object: act3, revision: act3Rev },
        ],
      };
    }),
  );
}

/**
 * Provisions realistic EIGOS multi-variant Scenario comparison samples & offline evaluation suites.
 */
export async function provisionScenarioEvaluations(
  db: Database,
  metadata: Metadata,
  actions: Actions,
  functions: Functions,
  access: Access,
  rawInput: ProvisionScenarioEvaluationsInput,
) {
  const input = provisionScenarioEvaluationsSchema.parse(rawInput);
  await initializeActionUndo(db);
  await initializeScenarioLifecycle(db);
  await initializeScenarioEvaluations(db);
  const model = await metadata.active('Eigos');
  await access.refresh();

  const nowMs = Date.now();
  const observedAt = new Date(nowMs - 60_000).toISOString();
  const evaluatedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + 7 * 86_400_000).toISOString();

  const arrivalCase = await seedScheduleCase(db, access, model, {
    namespace: input.namespace,
    key: 'shanghai-arrival-handoff',
    caseName: 'ShanghaiArrivalHandoff',
    planTitle: '虹桥落地接驳与外滩会晤计划',
    dateStr: utcDateAfterDays(nowMs, 2),
    observedAt,
    evaluatedAt,
    expiresAt,
    activityNames: ['虹桥T2专车接驳至静安酒店', '酒店入住休整与简报核对', '外滩客户高管晚宴会晤'],
    debriefName: '晚间纪要复盘与次日行程确认',
  });

  const roadshowCase = await seedScheduleCase(db, access, model, {
    namespace: input.namespace,
    key: 'cross-city-roadshow',
    caseName: 'CrossCityRoadshow',
    planTitle: '陆家嘴跨城路演衔接计划',
    dateStr: utcDateAfterDays(nowMs, 3),
    observedAt,
    evaluatedAt,
    expiresAt,
    activityNames: ['机构路演专场A', '午后中场转换与材料校准', '投资人闭门深访专场B'],
    debriefName: '路演反馈汇总与回程专车确认',
  });

  const scenarios = new Scenarios(db);
  const evaluations = new ScenarioEvaluations(db, actions, functions);

  const act2Rev = arrivalCase.evidence.find(item => item.object.id === arrivalCase.activities.second.id)!.revision;
  const act3Rev = arrivalCase.evidence.find(item => item.object.id === arrivalCase.activities.third.id)!.revision;

  const createComparisonScenario = async (
    slug: string,
    name: string,
    description: string,
    stage: (scenarioModel: PublishedOntology) => Promise<void>,
  ) => {
    const created = await scenarios.create(access, model, {
      requestId: `${input.requestId}:scenario:${input.namespace}:${slug}`,
      name,
      kind: 'persisted',
      description,
    });
    const currentView = await scenarios.view(access, model, created.id);
    const reader = new Objects(db, currentView, access);
    const currentAct2 = await reader.read(arrivalCase.activities.second);
    const alreadyStaged =
      slug === 'compact-direct'
        ? currentAct2.properties.start === arrivalCase.slots.compactSecond.start
        : slug === 'safe-buffer'
          ? currentAct2.properties.start === arrivalCase.slots.safeSecond.start
          : (await reader.follow(arrivalCase.plan, 'activities')).length >= 4;
    if (!alreadyStaged) {
      await stage(currentView);
    }
    const listed = await scenarios.list(access, model);
    const latest = listed.items.find(item => item.id === created.id);
    return {
      id: created.id,
      name,
      revision: latest?.revision ?? created.revision,
    };
  };

  const compactScenario = await createComparisonScenario(
    'compact-direct',
    '方案A：紧凑直达压缩排程',
    '将衔接缓冲压缩至 5 分钟以尽早结束晚间会晤（高时间效率、紧缓冲风险）',
    async view => {
      await actions.apply(
        access,
        view,
        'StageScheduleRecommendation',
        {
          plan: arrivalCase.plan,
          moves: [
            {
              activity: arrivalCase.activities.second,
              revision: act2Rev,
              ...arrivalCase.slots.compactSecond,
            },
            {
              activity: arrivalCase.activities.third,
              revision: act3Rev,
              ...arrivalCase.slots.compactThird,
            },
          ],
        },
        `${input.requestId}:stage:compact-direct`,
      );
    },
  );

  const safeBufferScenario = await createComparisonScenario(
    'safe-buffer',
    '方案B：安全缓冲稳健排程',
    '在接驳与晚宴前后均预留 >=25 分钟安全缓冲（抗航变与晚高峰拥堵）',
    async view => {
      await actions.apply(
        access,
        view,
        'StageScheduleRecommendation',
        {
          plan: arrivalCase.plan,
          moves: [
            {
              activity: arrivalCase.activities.second,
              revision: act2Rev,
              ...arrivalCase.slots.safeSecond,
            },
            {
              activity: arrivalCase.activities.third,
              revision: act3Rev,
              ...arrivalCase.slots.safeThird,
            },
          ],
        },
        `${input.requestId}:stage:safe-buffer`,
      );
    },
  );

  const eveningDebriefScenario = await createComparisonScenario(
    'evening-debrief',
    '方案C：增补晚间复盘扩充排程',
    '保持核心缓冲并在晚宴后增补 60 分钟复盘活动（更高日历利用率与活动产出）',
    async view => {
      await actions.apply(
        access,
        view,
        'SaveScheduleActivity',
        {
          plan: arrivalCase.plan,
          id: arrivalCase.slots.eveningDebrief.id,
          name: arrivalCase.slots.eveningDebrief.name,
          start: arrivalCase.slots.eveningDebrief.start,
          end: arrivalCase.slots.eveningDebrief.end,
          predecessors: [arrivalCase.activities.third],
        },
        `${input.requestId}:stage:evening-debrief`,
      );
    },
  );

  const compareInput: CompareInput = {
    scenarios: [
      { id: compactScenario.id, revision: compactScenario.revision },
      { id: safeBufferScenario.id, revision: safeBufferScenario.revision },
      { id: eveningDebriefScenario.id, revision: eveningDebriefScenario.revision },
    ],
    aggregates: [
      {
        set: {
          op: 'query',
          query: {
            type: 'ScheduledActivity',
            from: {
              object: arrivalCase.plan,
              link: 'activities',
            },
          },
        },
        groupBy: [],
        metrics: {
          scheduledActivities: { op: 'count' },
        },
      },
    ],
    metrics: [
      { name: 'valid', function: 'validateSchedule', input: { plan: arrivalCase.plan }, path: ['valid'] },
      { name: 'violationCount', function: 'evaluateSchedulePlanMetrics', input: { plan: arrivalCase.plan }, path: ['violationCount'] },
      { name: 'activityCount', function: 'evaluateSchedulePlanMetrics', input: { plan: arrivalCase.plan }, path: ['activityCount'] },
      { name: 'minGapMinutes', function: 'evaluateSchedulePlanMetrics', input: { plan: arrivalCase.plan }, path: ['minGapMinutes'] },
      { name: 'avgGapMinutes', function: 'evaluateSchedulePlanMetrics', input: { plan: arrivalCase.plan }, path: ['avgGapMinutes'] },
      { name: 'makespanMinutes', function: 'evaluateSchedulePlanMetrics', input: { plan: arrivalCase.plan }, path: ['makespanMinutes'] },
      { name: 'totalFreeMinutes', function: 'evaluateSchedulePlanMetrics', input: { plan: arrivalCase.plan }, path: ['totalFreeMinutes'] },
      { name: 'utilizationRatio', function: 'evaluateSchedulePlanMetrics', input: { plan: arrivalCase.plan }, path: ['utilizationRatio'] },
      { name: 'riskTier', function: 'evaluateSchedulePlanMetrics', input: { plan: arrivalCase.plan }, path: ['riskTier'] },
    ],
  };

  const suiteName = `EIGOS 行程多方案缓冲与利用率比选基准 (${input.namespace})`;
  const existingSuites = await evaluations.listSuites(access, model);
  const matchingSuite = existingSuites.suites.find(item => String(item.name) === suiteName);

  const buildCasePayload = (seeded: SeededPlanCase) => {
    const secondRev = seeded.evidence.find(item => item.object.id === seeded.activities.second.id)!.revision;
    const secondObj = seeded.activities.second;
    return {
      name: seeded.name,
      evaluatedAt: seeded.evaluatedAt,
      inputs: {
        plan: seeded.plan,
        secondActivity: secondObj,
        secondRevision: secondRev,
        secondName: '中场休整与衔接准备',
        compactStart: seeded.slots.compactSecond.start,
        compactEnd: seeded.slots.compactSecond.end,
        safeStart: seeded.slots.safeSecond.start,
        safeEnd: seeded.slots.safeSecond.end,
        debriefId: seeded.slots.eveningDebrief.id,
        debriefName: seeded.slots.eveningDebrief.name,
        debriefStart: seeded.slots.eveningDebrief.start,
        debriefEnd: seeded.slots.eveningDebrief.end,
        debriefPredecessors: [seeded.activities.third],
      },
      evidence: seeded.evidence,
    };
  };

  const suiteTrial = {
    cases: [buildCasePayload(arrivalCase), buildCasePayload(roadshowCase)],
    variants: [
      {
        name: 'CompactDirect',
        steps: [
          {
            kind: 'action' as const,
            name: 'CompressSecondLeg',
            action: 'SaveScheduleActivity',
            input: {
              plan: { input: 'plan' },
              id: { value: 'leg-2' },
              activity: { input: 'secondActivity' },
              revision: { input: 'secondRevision' },
              name: { input: 'secondName' },
              start: { input: 'compactStart' },
              end: { input: 'compactEnd' },
              predecessors: { value: [] },
            },
          },
          {
            kind: 'check' as const,
            name: 'FeasibleSchedule',
            function: 'validateSchedule',
            input: { plan: { input: 'plan' } },
            path: ['valid'],
            equals: true,
          },
        ],
      },
      {
        name: 'SafeBuffer',
        steps: [
          {
            kind: 'action' as const,
            name: 'ExpandSafetyBuffer',
            action: 'SaveScheduleActivity',
            input: {
              plan: { input: 'plan' },
              id: { value: 'leg-2' },
              activity: { input: 'secondActivity' },
              revision: { input: 'secondRevision' },
              name: { input: 'secondName' },
              start: { input: 'safeStart' },
              end: { input: 'safeEnd' },
              predecessors: { value: [] },
            },
          },
          {
            kind: 'check' as const,
            name: 'OptimalRiskTier',
            function: 'evaluateSchedulePlanMetrics',
            input: { plan: { input: 'plan' } },
            path: ['riskTier'],
            equals: 'optimal',
          },
        ],
      },
      {
        name: 'EveningDebrief',
        steps: [
          {
            kind: 'action' as const,
            name: 'AppendEveningDebrief',
            action: 'SaveScheduleActivity',
            input: {
              plan: { input: 'plan' },
              id: { input: 'debriefId' },
              name: { input: 'debriefName' },
              start: { input: 'debriefStart' },
              end: { input: 'debriefEnd' },
              predecessors: { input: 'debriefPredecessors' },
            },
          },
          {
            kind: 'check' as const,
            name: 'FeasibleExpandedSchedule',
            function: 'validateSchedule',
            input: { plan: { input: 'plan' } },
            path: ['valid'],
            equals: true,
          },
        ],
      },
    ],
    metrics: [
      { name: 'valid', function: 'validateSchedule', input: { plan: { input: 'plan' } }, path: ['valid'] },
      { name: 'violationCount', function: 'evaluateSchedulePlanMetrics', input: { plan: { input: 'plan' } }, path: ['violationCount'] },
      { name: 'activityCount', function: 'evaluateSchedulePlanMetrics', input: { plan: { input: 'plan' } }, path: ['activityCount'] },
      { name: 'minGapMinutes', function: 'evaluateSchedulePlanMetrics', input: { plan: { input: 'plan' } }, path: ['minGapMinutes'] },
      { name: 'makespanMinutes', function: 'evaluateSchedulePlanMetrics', input: { plan: { input: 'plan' } }, path: ['makespanMinutes'] },
      { name: 'totalFreeMinutes', function: 'evaluateSchedulePlanMetrics', input: { plan: { input: 'plan' } }, path: ['totalFreeMinutes'] },
      { name: 'utilizationRatio', function: 'evaluateSchedulePlanMetrics', input: { plan: { input: 'plan' } }, path: ['utilizationRatio'] },
      { name: 'riskTier', function: 'evaluateSchedulePlanMetrics', input: { plan: { input: 'plan' } }, path: ['riskTier'] },
    ],
  };

  const savedSuite = await evaluations.saveSuite(access, model, {
    ...(matchingSuite ? { id: matchingSuite.id, revision: matchingSuite.revision } : {}),
    requestId: `${input.requestId}:suite:${input.namespace}:${matchingSuite ? matchingSuite.revision : 0}`,
    name: suiteName,
    trial: suiteTrial,
  });

  if (!input.runNow) {
    return {
      release: model.release,
      cases: [
        { name: arrivalCase.name, plan: arrivalCase.plan, evaluatedAt: arrivalCase.evaluatedAt },
        { name: roadshowCase.name, plan: roadshowCase.plan, evaluatedAt: roadshowCase.evaluatedAt },
      ],
      scenarios: [compactScenario, safeBufferScenario, eveningDebriefScenario],
      suite: { id: savedSuite.id, revision: savedSuite.revision, name: suiteName },
      compareInput,
    };
  }

  const comparison = await evaluations.compare(access, model, compareInput as z.output<typeof compareScenariosSchema>);
  const suiteRun = await evaluations.runSuite(access, model, { id: savedSuite.id, revision: savedSuite.revision });

  return {
    release: model.release,
    cases: [
      { name: arrivalCase.name, plan: arrivalCase.plan, evaluatedAt: arrivalCase.evaluatedAt },
      { name: roadshowCase.name, plan: roadshowCase.plan, evaluatedAt: roadshowCase.evaluatedAt },
    ],
    scenarios: [compactScenario, safeBufferScenario, eveningDebriefScenario],
    suite: { id: savedSuite.id, revision: savedSuite.revision, name: suiteName },
    compareInput,
    comparison,
    suiteRun,
  };
}

/**
 * Idempotently provisions Palantir Automate real-time monitoring rules & operational workflows for EIGOS.
 */
export async function provisionEigosAutomations(
  db: Database,
  metadata: Metadata,
  actions: Actions,
  access: Access,
  rawInput: ProvisionEigosAutomationsInput,
) {
  const input = provisionEigosAutomationsSchema.parse(rawInput);
  await initializeScenarioLifecycle(db);
  await initializeAutomation(db);
  await initializeProcessNotifications(db);
  const model = await metadata.active('Eigos');
  await access.refresh();
  const automation = new Automation(db, metadata, actions);
  const owner = access.principal.owner;

  const existingWorkflows = new Map<string, { id: string; revision: number; publishedTarget: string | null }>();
  for (const row of (
    await db.query<{ id: string; name: string; revision: number; published_target: string | null }>(
      `SELECT id, name, revision, published_target FROM ${db.schema}.workflows
       WHERE owner=$1 AND ontology=$2 AND body->>'kind' IS NULL`,
      [owner, model.document.id],
    )
  ).rows) {
    existingWorkflows.set(row.name, {
      id: row.id,
      revision: Number(row.revision),
      publishedTarget: row.published_target,
    });
  }

  const existingRules = new Map<string, { id: string; revision: number }>();
  for (const row of (
    await db.query<{ id: string; name: string; revision: number }>(
      `SELECT id, name, revision FROM ${db.schema}.object_rules
       WHERE owner=$1 AND ontology=$2 AND NOT (body ? 'machineryReview')`,
      [owner, model.document.id],
    )
  ).rows) {
    existingRules.set(row.name, { id: row.id, revision: Number(row.revision) });
  }

  const canManageDefinition = access.allows({
    ontology: model.document.id,
    resource: model.document.id,
    permission: 'manage_definition',
  });
  const upsertWorkflow = async (
    spec: {
      name: string;
      description: string;
      steps: Array<{
        name: string;
        action: string;
        input: Record<string, { literal: unknown } | { property: string } | { object: true } | { step: string }>;
      }>;
      proposal?: Record<string, unknown>;
      publishTarget?: string;
    },
  ) => {
    const prev = existingWorkflows.get(spec.name);
    const saved = await automation.workflow(access, model, {
      ...(prev ? { id: prev.id, revision: prev.revision } : {}),
      name: spec.name,
      description: spec.description,
      steps: spec.steps,
      ...(spec.proposal ? { proposal: spec.proposal } : {}),
    });
    let published = false;
    if (input.publishWorkflows && spec.publishTarget && canManageDefinition) {
      await automation.publishWorkflow(access, model, {
        id: saved.id,
        revision: saved.revision,
        targetType: spec.publishTarget,
      });
      published = true;
    }
    return { id: saved.id, name: saved.name, revision: saved.revision, published, targetType: spec.publishTarget ?? null };
  };

  const upsertRule = async (spec: Record<string, unknown> & { name: string }) => {
    const prev = existingRules.get(spec.name);
    const saved = await automation.rule(access, model, {
      ...(prev ? { id: prev.id, revision: prev.revision } : {}),
      enabled: true,
      ...spec,
    });
    return { id: saved.id, name: saved.name, revision: saved.revision };
  };

  const workflows: Array<{ id: string; name: string; revision: number; published: boolean; targetType: string | null }> = [];

  const expireHoldWf = await upsertWorkflow({
    name: 'EIGOS 餐位留座超时自动释放工作流',
    description: '对已超时未确认的 TableCheck 留座记录执行幂等释放，避免长期占用餐位锁定资源。',
    steps: [
      {
        name: 'ExpireTableCheckHold',
        action: 'ExpireTableCheckReservation',
        input: { commitment: { object: true } },
      },
    ],
    publishTarget: 'TableCheckReservation',
  });
  workflows.push(expireHoldWf);

  const reconcileRideWf = await upsertWorkflow({
    name: 'EIGOS 即时打车状态不明自动核账工作流',
    description: '针对响应中断或状态不明的滴滴即时叫车记录，通过原始订单回读恢复确定态，绝不重复发单。',
    steps: [
      {
        name: 'ReconcileOriginalRide',
        action: 'ReconcileDidiImmediateRide',
        input: { ride: { object: true } },
      },
    ],
    publishTarget: 'DidiImmediateRide',
  });
  workflows.push(reconcileRideWf);

  const recheckContinuityWf = await upsertWorkflow({
    name: 'EIGOS 行程连续性跨源联动重检工作流',
    description: '当关联航班监测或酒店订单状态发生变更时，自动重算接驳窗口并更新行程连续性风险等级。',
    steps: [
      {
        name: 'RecheckItineraryContinuity',
        action: 'CheckItineraryContinuity',
        input: { continuity: { object: true } },
      },
    ],
    publishTarget: 'ItineraryContinuity',
  });
  workflows.push(recheckContinuityWf);

  const hasTaskScopes =
    access.principal.scopes.includes('tasks:read') &&
    access.principal.scopes.includes('tasks:write');
  if (hasTaskScopes) {
    const defaultReviewer = owner === 'pa-reviewer' ? 'pa-approver' : 'pa-reviewer';
    const reviewers = (input.reviewers ?? [defaultReviewer]).filter(reviewer => reviewer !== owner);
    if (reviewers.length > 0) {
      const proposalWf = await upsertWorkflow({
        name: 'EIGOS 行程受阻认知重排提案工作流',
        description: '在隔离 Scenario 中自动搜索可行时段并生成经 validateSchedule 校验的重排提案，交由 PA 审阅确认。',
        steps: [],
        proposal: {
          name: '行程受阻自动重排候选方案',
          mergeAction: 'CommitSchedulePlan',
          mergeObjectParameter: 'plan',
          goal: '读取当前受影响行程计划及其日历约束，计算可行缓冲调整并在 Scenario 中暂存经校验的活动重排提案。',
          actions: ['SaveScheduleActivity', 'StageScheduleRecommendation'],
          functions: ['readSchedulePlan', 'findScheduleSlots', 'recommendSchedule', 'evaluateSchedulePlanMetrics'],
          validation: { function: 'validateSchedule', objectParameter: 'plan' },
          reviewers,
          timeoutSeconds: 900,
          maxToolCalls: 16,
        },
      });
      workflows.push(proposalWf);
    }
  }

  const rules: Array<{ id: string; name: string; revision: number }> = [];

  // 1. Process dwell + direct Action: expire held TableCheck reservations after 10m SLA.
  rules.push(
    await upsertRule({
      name: 'TableCheck 留座超时自动释放',
      process: { type: 'TableCheckReservationStateLog', to: 'held', dwellSeconds: 600 },
      effect: {
        action: 'ExpireTableCheckReservation',
        input: { commitment: { object: true } },
      },
    }),
  );

  // 2. Process dwell + readback Action: reconcile unknown DidiImmediateRide after 3m SLA.
  rules.push(
    await upsertRule({
      name: '滴滴即时叫车未知状态自动回查',
      process: { type: 'DidiImmediateRideStateLog', to: 'unknown', dwellSeconds: 180 },
      effect: {
        action: 'ReconcileDidiImmediateRide',
        input: { ride: { object: true } },
      },
    }),
  );

  // 3. Process dwell + readback Action: refresh unknown LocalDeliveryCheckout after 5m SLA.
  rules.push(
    await upsertRule({
      name: '即时配送下单状态不明自动回读',
      process: { type: 'LocalDeliveryCheckoutStateLog', to: 'order_unknown', dwellSeconds: 300 },
      effect: {
        action: 'RefreshLocalDeliveryOrder',
        input: { checkout: { object: true } },
      },
    }),
  );

  // 4. Cross-object cascade (`effect.related`): hotel cancellation cascades to linked EventTrips.
  rules.push(
    await upsertRule({
      name: '飞猪酒店退订级联重审关联定时用车',
      process: { type: 'FliggyHotelBookingStateLog', to: 'canceled' },
      effect: {
        action: 'ReviewTripHotelDependency',
        input: {},
        related: {
          path: ['dependentTrips'],
          sourceParameter: 'booking',
          transitionParameter: 'transition',
          targetParameter: 'trip',
        },
      },
    }),
  );

  // 5. Object-set field-change (`query` + `onModified` across links) -> Workflow.
  rules.push(
    await upsertRule({
      name: '行程连续性外部航班与酒店观测变更自动重检',
      workflow: recheckContinuityWf.id,
      query: {
        type: 'ItineraryContinuity',
        where: { state: 'watching' },
      },
      onModified: {
        includeAdded: false,
        watch: [
          { path: [], properties: ['flightObservation', 'hotelObservation'] },
          { path: ['flightWatch'], properties: ['state', 'observedAt'] },
          { path: ['hotelBooking'], properties: ['state', 'observedAt'] },
        ],
      },
    }),
  );

  // 6. Process dwell -> Notification (`notify`): authorized EventTrip awaiting dispatch > 2h.
  rules.push(
    await upsertRule({
      name: '定时专车已授权长时间未发车预警',
      process: { type: 'EventTripStateLog', to: 'authorized', dwellSeconds: 7200 },
      notify: {
        message: '定时出行已授权超过 2 小时仍未进入发车态，请核验关联活动或航班窗口。',
      },
    }),
  );

  // 7. Process dwell -> Notification (`notify`): FliggyHotelBooking pending_confirmation > 1h.
  rules.push(
    await upsertRule({
      name: '飞猪酒店待确认超时预警',
      process: { type: 'FliggyHotelBookingStateLog', to: 'pending_confirmation', dwellSeconds: 3600 },
      notify: {
        message: '酒店订单待商家确认已超过 1 小时，建议发起独立房态回读核验。',
      },
    }),
  );

  // 8–10. FliggyFlightBookingIssuanceStateLog SLA dwell alerts (unpaid / payment_unverified / awaiting_issuance).
  rules.push(
    await upsertRule({
      name: '飞猪机票未支付超时预警',
      process: { type: 'FliggyFlightBookingIssuanceStateLog', to: 'unpaid', dwellSeconds: 900 },
      notify: {
        message: '飞猪机票订单未支付已超过 15 分钟，存在锁座失效或舱位变动风险，请尽快确认或关闭。',
      },
    }),
  );
  rules.push(
    await upsertRule({
      name: '飞猪机票支付待核验超时预警',
      process: { type: 'FliggyFlightBookingIssuanceStateLog', to: 'payment_unverified', dwellSeconds: 300 },
      notify: {
        message: '飞猪机票支付核验已持续超过 5 分钟，请发起独立订单回读确认实付结果。',
      },
    }),
  );
  rules.push(
    await upsertRule({
      name: '飞猪机票待出票超时预警',
      process: { type: 'FliggyFlightBookingIssuanceStateLog', to: 'awaiting_issuance', dwellSeconds: 1800 },
      notify: {
        message: '飞猪机票待出票已超过 30 分钟，请核验出票进度与关联航班衔接窗口。',
      },
    }),
  );

  // 11–12. FlightWatchStateLog canceled trigger & telemetry unavailable dwell alert.
  rules.push(
    await upsertRule({
      name: '航班监控取消状态通知',
      process: { type: 'FlightWatchStateLog', to: 'canceled' },
      notify: {
        message: '航班监测已进入取消态，请确认是否因航班取消或改签需要同步调整后续接驳行程。',
      },
    }),
  );
  rules.push(
    await upsertRule({
      name: '航班监控状态源不可用超时预警',
      process: { type: 'FlightWatchStateLog', to: 'unavailable', dwellSeconds: 1800 },
      notify: {
        message: '航班监控状态源连续 30 分钟不可用，可能影响航班延误或取消感知，请人工复核航班动态。',
      },
    }),
  );

  // 13–14. DidiRideWatchStateLog SLA dwell alerts (matching / driver_arrived).
  rules.push(
    await upsertRule({
      name: '滴滴叫车匹配司机超时预警',
      process: { type: 'DidiRideWatchStateLog', to: 'matching', dwellSeconds: 300 },
      notify: {
        message: '滴滴打车匹配司机已超过 5 分钟，建议核验周边运力或考虑备选出行方案。',
      },
    }),
  );
  rules.push(
    await upsertRule({
      name: '滴滴司机到达候客超时预警',
      process: { type: 'DidiRideWatchStateLog', to: 'driver_arrived', dwellSeconds: 300 },
      notify: {
        message: '滴滴司机已到达上车点等待超过 5 分钟，请尽快前往上车点以免产生等候费或取消。',
      },
    }),
  );

  // 15–16. EventRegistrationStateLog SLA dwell alerts (pending_approval / waitlisted).
  rules.push(
    await upsertRule({
      name: '活动报名主办方审批超时预警',
      process: { type: 'EventRegistrationStateLog', to: 'pending_approval', dwellSeconds: 3600 },
      notify: {
        message: '活动报名等待主办方审核已超过 1 小时，建议刷新报名状态确认是否获批。',
      },
    }),
  );
  rules.push(
    await upsertRule({
      name: '活动报名候补排队超时预警',
      process: { type: 'EventRegistrationStateLog', to: 'waitlisted', dwellSeconds: 1800 },
      notify: {
        message: '活动报名处于候补状态已超过 30 分钟，请关注席位释放或安排备选行程。',
      },
    }),
  );

  // 17. LuckinPickupOrderStateLog SLA dwell alert (awaiting_payment > 15m).
  rules.push(
    await upsertRule({
      name: '瑞幸自提订单待支付超时预警',
      process: { type: 'LuckinPickupOrderStateLog', to: 'awaiting_payment', dwellSeconds: 900 },
      notify: {
        message: '瑞幸自提订单待支付已超过 15 分钟，请注意在自动取消前完成支付或确认状态。',
      },
    }),
  );

  // 18. McDonaldsDeliveryOrderStateLog SLA dwell alert (awaiting_payment > 15m).
  rules.push(
    await upsertRule({
      name: '麦当劳外卖订单待支付超时预警',
      process: { type: 'McDonaldsDeliveryOrderStateLog', to: 'awaiting_payment', dwellSeconds: 900 },
      notify: {
        message: '麦当劳外送订单待支付已超过 15 分钟，请尽快确认支付状态以免订单关闭。',
      },
    }),
  );

  // 19–20. MerchantAgentBookingStateLog SLA dwell alerts (held / unknown).
  rules.push(
    await upsertRule({
      name: '商户 Agent 留座锁定超时预警',
      process: { type: 'MerchantAgentBookingStateLog', to: 'held', dwellSeconds: 600 },
      notify: {
        message: '商户 Agent 留座锁定已超过 10 分钟仍未最终确认，请尽快确认条款或释放留座。',
      },
    }),
  );
  rules.push(
    await upsertRule({
      name: '商户 Agent 预订未知状态超时预警',
      process: { type: 'MerchantAgentBookingStateLog', to: 'unknown', dwellSeconds: 180 },
      notify: {
        message: '商户 Agent 预订停留在未知状态已超过 3 分钟，请发起独立对账确认结果。',
      },
    }),
  );

  if (input.includeSandbox && db.sandboxEnabled) {
    for (const sandboxRule of syntheticPartnerRideRules) {
      rules.push(await upsertRule(sandboxRule as Record<string, unknown> & { name: string }));
    }
    // Sandbox StripeLinkPaymentRequestStatusLog SLA dwell alerts (awaiting_payment / processing).
    rules.push(
      await upsertRule({
        name: 'Stripe Link 付款请求待支付超时预警',
        process: { type: 'StripeLinkPaymentRequestStatusLog', to: 'awaiting_payment', dwellSeconds: 900 },
        notify: {
          message: 'Stripe Link 付款请求等待支付已超过 15 分钟，请核验用户支付状态或重新生成结账链接。',
        },
      }),
    );
    rules.push(
      await upsertRule({
        name: 'Stripe Link 付款处理中超时预警',
        process: { type: 'StripeLinkPaymentRequestStatusLog', to: 'processing', dwellSeconds: 300 },
        notify: {
          message: 'Stripe Link 付款处于处理中已超过 5 分钟，请执行独立支付状态回读核验清算结果。',
        },
      }),
    );
  }

  return {
    release: model.release,
    workflows,
    rules,
  };
}
